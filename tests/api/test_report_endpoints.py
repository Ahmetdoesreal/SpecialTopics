"""API-14: /reports/* serve DATA-09 counts and DATA-10 history to organizers only."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api import create_app
from campus_tickets_api.events.oxigraph_repository import OxigraphEventRepository
from campus_tickets_data import CheckInLog, ProvenanceLog, TicketStore
from campus_tickets_model.iri import event_iri
from fastapi.testclient import TestClient
from openapi_schemas import component
from rdflib import URIRef

ORG = URIRef("https://campus-tickets.example/org/music-club")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
NOW = datetime(2027, 5, 21, 9, tzinfo=UTC).timestamp()


def txid(n: int) -> str:
    return f"{n:064x}"


def event_input(name: str, starts: str, ends: str) -> dict:
    return {
        "name": name,
        "starts_at": starts,
        "ends_at": ends,
        "capacity": 10,
        "price": 200,
        "currency": "TRY",
        "resale_cap": 200,
    }


@pytest.fixture
def setup():
    """Spring: 3 tickets, #0 assigned and transferred, #1 assigned; #0 and #1 checked in
    at 18:10 (north-1) and 19:20 (south_2) UTC. Jazz: an event with nothing minted."""
    store = TicketStore()
    events = OxigraphEventRepository(store)
    spring = events.create(
        event_input("Spring Fest", "2027-05-14T18:00:00Z", "2027-05-14T23:00:00Z")
    )
    jazz = events.create(event_input("Jazz", "2027-06-01T18:00:00Z", "2027-06-01T22:00:00Z"))
    log = ProvenanceLog(store)
    mint = txid(1)
    log.record_mint(mint, range(3), organizer=ORG, event=event_iri(spring["id"]))
    t0, t1 = f"{mint}:0", f"{mint}:1"
    log.record_move("assignment", txid(2), mint_outpoint=t0, spent=t0, vout=0, holder_pubkey=ALICE)
    log.record_move(
        "transfer",
        txid(3),
        mint_outpoint=t0,
        spent=f"{txid(2)}:0",
        vout=0,
        holder_pubkey=BOB,
        price=Decimal("180"),
        at=datetime(2027, 5, 10, 12, tzinfo=UTC),
    )
    log.record_move("assignment", txid(4), mint_outpoint=t1, spent=t1, vout=0, holder_pubkey=ALICE)
    gates = CheckInLog(store, log)
    gates.record(t0, gate_id="north-1", at=datetime(2027, 5, 14, 18, 10, tzinfo=UTC))
    gates.record(t1, gate_id="south_2", at=datetime(2027, 5, 14, 19, 20, tzinfo=UTC))
    app = create_app(events, store=store, clock=lambda: NOW)
    return TestClient(app, headers=ORGANIZER), spring["id"], jazz["id"], mint


def test_summary_lists_every_event_with_counts_and_hours(setup):
    client, spring, jazz, _ = setup
    response = client.get("/reports/summary")
    assert response.status_code == 200
    body = response.json()
    assert not list(component("ReportSummary").iter_errors(body))
    assert body["generated_at"] == "2027-05-21T09:00:00Z"
    assert [(e["event_id"], e["minted"], e["transferred"], e["used"]) for e in body["events"]] == [
        (spring, 3, 1, 2),
        (jazz, 0, 0, 0),
    ]
    assert body["events"][0]["capacity"] == 10
    assert body["checkins_by_hour"] == [
        {"event_id": spring, "hour": "2027-05-14T18:00:00Z", "count": 1, "by_gate": {"north-1": 1}},
        {"event_id": spring, "hour": "2027-05-14T19:00:00Z", "count": 1, "by_gate": {"south_2": 1}},
    ]


def test_event_report_in_a_time_zone(setup):
    client, spring, _, _ = setup
    body = client.get(f"/reports/events/{spring}", params={"tz": "Europe/Istanbul"}).json()
    assert not list(component("EventReport").iter_errors(body))
    assert (body["minted"], body["transferred"], body["used"]) == (3, 1, 2)
    assert body["tz"] == "Europe/Istanbul"
    assert [h["hour"] for h in body["checkins_by_hour"]] == [
        "2027-05-14T21:00:00+03:00",
        "2027-05-14T22:00:00+03:00",
    ]
    utc = client.get(f"/reports/events/{spring}").json()
    assert utc["tz"] == "UTC"
    assert utc["checkins_by_hour"][0]["hour"] == "2027-05-14T18:00:00Z"


def test_event_report_for_an_event_without_tickets(setup):
    client, _, jazz, _ = setup
    body = client.get(f"/reports/events/{jazz}").json()
    assert (body["minted"], body["used"], body["checkins_by_hour"]) == (0, 0, [])


def test_transfer_report(setup):
    client, spring, jazz, mint = setup
    body = client.get(f"/reports/events/{spring}/transfers").json()
    assert not list(component("TransferReport").iter_errors(body))
    assert (body["event_id"], body["transferred"], body["transfers"]) == (spring, 1, 1)
    first = body["tickets"][0]
    assert first["ticket_id"] == f"{mint}:0"
    assert first["holder_pubkey"] == BOB
    assert [(m["kind"], m["from_pubkey"], m["to_pubkey"], m["price"]) for m in first["moves"]] == [
        ("assignment", None, ALICE, None),
        ("transfer", ALICE, BOB, 180.0),
    ]
    assert [t["transfer_count"] for t in body["tickets"]] == [1, 0, 0]
    assert client.get(f"/reports/events/{jazz}/transfers").json()["tickets"] == []


@pytest.mark.parametrize(
    "path",
    ["/reports/events/nope", "/reports/events/nope/transfers"],
)
def test_unknown_event_is_404(setup, path):
    client, *_ = setup
    response = client.get(path)
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")


@pytest.mark.parametrize("tz", ["Mars/Olympus", "../etc/passwd", "x" * 65])
def test_bad_time_zone_is_422(setup, tz):
    client, spring, _, _ = setup
    response = client.get(f"/reports/events/{spring}", params={"tz": tz})
    assert response.status_code == 422


@pytest.mark.parametrize(
    "path", ["/reports/summary", "/reports/events/{e}", "/reports/events/{e}/transfers"]
)
def test_organizer_only(setup, path):
    client, spring, _, _ = setup
    url = path.format(e=spring)
    assert client.get(url, headers={"Authorization": ""}).status_code == 401
    assert client.get(url, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.get(url, headers=gate_headers()).status_code == 403
