"""API-02: events validated with pySHACL and stored in Oxigraph."""

from __future__ import annotations

import socket
import threading
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.events.jsonld import (
    event_to_jsonld,
    jsonld_to_event,
    shacl_field_errors,
    to_decimal,
    to_minor,
)
from campus_tickets_api.events.oxigraph_repository import OxigraphEventRepository
from campus_tickets_api.events.repository import EventNotEditableError, EventNotFoundError
from campus_tickets_api.events.validation import check_event_json, validate_event_input
from campus_tickets_api.storage import SparqlHttpStore, StoreUnavailableError, store_from_env
from campus_tickets_data import EventRepository, TicketStore
from campus_tickets_model.shacl import validate
from fastapi.testclient import TestClient
from openapi_schemas import errors
from pyoxigraph import QueryBoolean, QueryResultsFormat, QuerySolutions, RdfFormat, Store

PROBLEM = "./schemas/error.schema.json"
EVENT = "#/components/schemas/Event"


def server_event(event_input, **extra) -> dict:
    return {
        **event_input,
        "id": "bahar-senligi-2027",
        "status": "draft",
        "max_transfers": 3,
        "mint_txid": None,
        **extra,
    }


# --- JSON-LD mapping ---------------------------------------------------------------


def test_contract_event_maps_to_a_conforming_music_event(event_input):
    doc = event_to_jsonld(server_event(event_input))
    assert doc["type"] == "MusicEvent"
    assert doc["id"] == "https://campus-tickets.example/event/bahar-senligi-2027"
    assert doc["offers"]["price"] == "250.00" and doc["offers"]["resaleCap"] == "200.00"
    assert doc["location"]["name"] == "Amfi"
    assert validate(doc).conforms


def test_money_converts_between_minor_units_and_decimals():
    assert [to_decimal(v) for v in (0, 1, 25000, 2**53 - 1)] == [
        "0.00",
        "0.01",
        "250.00",
        "90071992547409.91",
    ]
    assert [to_minor(v) for v in ("250", "250.00", "0.01", Decimal("1.5"))] == [
        25000,
        25000,
        1,
        150,
    ]
    with pytest.raises(ValueError):
        to_minor("0.001")


def test_stored_event_reads_back_as_the_same_contract_event(event_input):
    store = TicketStore()
    records = EventRepository(store)
    event = server_event(event_input, status="minted", mint_txid="ab" * 32)
    records.save(event_to_jsonld(event))
    assert jsonld_to_event(records.get(event["id"])) == event


def test_offsets_are_kept_and_utc_reads_back_as_z(event_input):
    store = TicketStore()
    records = EventRepository(store)
    event = server_event(event_input, starts_at="2027-05-14T18:00:00+03:00")
    records.save(event_to_jsonld(event))
    stored = jsonld_to_event(records.get(event["id"]))
    assert stored["starts_at"] == "2027-05-14T18:00:00+03:00"
    assert stored["ends_at"] == "2027-05-14T20:00:00Z"


def test_event_without_a_venue_has_no_location(event_input):
    del event_input["venue"]
    doc = event_to_jsonld(server_event(event_input))
    assert "location" not in doc
    assert "venue" not in jsonld_to_event(doc)


# --- SHACL is the rule layer ---------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "field", "code"),
    [
        ({"name": ""}, "/name", "invalid"),
        ({"name": "x" * 201}, "/name", "invalid"),
        ({"capacity": 0}, "/capacity", "out_of_range"),
        ({"capacity": 301}, "/capacity", "out_of_range"),
        ({"price": -1}, "/price", "invalid_money"),
        ({"resale_cap": -5}, "/resale_cap", "invalid_money"),
        ({"resale_cap": 25001}, "/resale_cap", "resale_cap_exceeds_price"),
        ({"currency": "try"}, "/currency", "invalid_currency"),
        ({"ends_at": "2027-05-14T15:00:00Z"}, "/ends_at", "ends_before_start"),
        ({"ends_at": "2027-05-14T17:59:59+03:00"}, "/ends_at", "ends_before_start"),
    ],
)
def test_value_rules_come_from_shacl(event_input, change, field, code):
    body = {**event_input, **change}
    assert check_event_json(body) == []  # the JSON stage lets it through
    shacl = shacl_field_errors(event_to_jsonld({**body, "id": "x", "status": "draft"}))
    assert [(e["field"], e["code"]) for e in shacl] == [(field, code)]
    assert shacl[0]["message"]  # the shape's sh:message
    assert {e["field"]: e["code"] for e in validate_event_input(body)} == {field: code}


def test_shacl_messages_reach_the_client(client, event_input):
    response = client.post("/events", json={**event_input, "capacity": 301})
    problem = response.json()
    assert response.status_code == 422 and errors(PROBLEM, problem) == []
    (error,) = problem["errors"]
    assert error == {
        "field": "/capacity",
        "code": "out_of_range",
        "message": "maximumAttendeeCapacity must be one integer between 1 and 300.",
    }


def test_several_rules_are_reported_together(client, event_input):
    body = {**event_input, "name": "", "capacity": 999, "currency": "tl", "extra": 1}
    response = client.post("/events", json=body)
    assert {e["field"]: e["code"] for e in response.json()["errors"]} == {
        "/extra": "unknown_field",
        "/name": "invalid",
        "/capacity": "out_of_range",
        "/currency": "invalid_currency",
    }


def test_a_broken_price_does_not_also_blame_the_resale_cap(event_input):
    found = validate_event_input({**event_input, "price": -1})
    assert [e["field"] for e in found] == ["/price"]


# --- Stored in Oxigraph ----------------------------------------------------------------


def test_created_events_are_music_event_graphs():
    store = TicketStore()
    client = TestClient(create_app(store=store), headers=ORGANIZER)
    event = client.post(
        "/events",
        json={
            "name": "Caz Gecesi",
            "starts_at": "2027-06-01T17:00:00Z",
            "ends_at": "2027-06-01T21:00:00Z",
            "capacity": 120,
            "price": 15000,
            "currency": "TRY",
            "resale_cap": 12000,
        },
    ).json()
    rows = store.select(
        "PREFIX schema: <https://schema.org/> PREFIX ct: <https://campus-tickets.example/ns#>"
        " SELECT ?g ?price ?cap WHERE { GRAPH ?g { ?e a schema:MusicEvent ;"
        " schema:offers ?o . ?o schema:price ?price ; ct:resaleCap ?cap } }"
    )
    assert rows == [
        {
            "g": "https://campus-tickets.example/event/caz-gecesi",
            "price": "150",
            "cap": "120",
        }
    ]
    assert event["price"] == 15000 and event["resale_cap"] == 12000


def test_events_survive_a_restart_on_disk(tmp_path, event_input, monkeypatch):
    monkeypatch.setenv("OXIGRAPH_PATH", str(tmp_path / "oxigraph"))
    first = TestClient(create_app(), headers=ORGANIZER)
    created = first.post("/events", json=event_input).json()
    first.app.state.events.store.flush()
    del first
    import gc

    gc.collect()  # release the RocksDB lock before reopening
    second = TestClient(create_app())
    assert second.get(f"/events/{created['id']}").json() == created


def test_repository_keeps_the_lifecycle_rules(event_input):
    repo = OxigraphEventRepository(TicketStore())
    event = repo.create(event_input)
    assert repo.create(event_input)["id"] == f"{event['id']}-2"
    repo.set_status(event["id"], "minting", mint_txid="cd" * 32)
    assert repo.get(event["id"])["mint_txid"] == "cd" * 32
    with pytest.raises(EventNotEditableError):
        repo.replace(event["id"], event_input)
    with pytest.raises(EventNotEditableError):
        repo.delete(event["id"])
    repo.clear_mint_txid(event["id"])
    repo.set_status(event["id"], "draft")
    assert repo.get(event["id"])["mint_txid"] is None
    repo.delete(event["id"])
    with pytest.raises(EventNotFoundError):
        repo.get(event["id"])
    with pytest.raises(EventNotFoundError):
        repo.get("not a slug!")
    with pytest.raises(ValueError):
        repo.set_status(f"{event['id']}-2", "sold")


# --- Oxigraph server over HTTP -----------------------------------------------------------


class SparqlServer:
    """A minimal SPARQL 1.1 protocol endpoint (/query, /update) over a pyoxigraph store."""

    def __init__(self) -> None:
        store = Store()
        self.store = store
        self.requests: list[str] = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"])).decode()
                requests.append(self.path)
                try:
                    if self.path == "/update":
                        store.update(body)
                        self.send_response(204)
                        self.end_headers()
                        return
                    result = store.query(body)
                    if isinstance(result, QuerySolutions | QueryBoolean):
                        data = result.serialize(format=QueryResultsFormat.JSON)
                        kind = "application/sparql-results+json"
                    else:
                        data = result.serialize(format=RdfFormat.N_TRIPLES)
                        kind = "application/n-triples"
                except SyntaxError as exc:
                    self.send_response(400)
                    self.end_headers()
                    self.wfile.write(str(exc).encode())
                    return
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def sparql_server():
    server = SparqlServer()
    yield server
    server.close()


def test_events_crud_against_an_oxigraph_server(sparql_server, event_input, monkeypatch):
    monkeypatch.setenv("OXIGRAPH_URL", sparql_server.url + "/")
    client = TestClient(create_app(), headers=ORGANIZER)
    assert isinstance(client.app.state.events.store, SparqlHttpStore)
    created = client.post("/events", json=event_input)
    assert created.status_code == 201
    event = created.json()
    assert errors(EVENT, event) == []
    assert client.get(f"/events/{event['id']}").json() == event
    assert client.get("/events").json() == [event]
    changed = client.put(f"/events/{event['id']}", json={**event_input, "capacity": 10}).json()
    assert changed["capacity"] == 10
    assert client.delete(f"/events/{event['id']}").status_code == 204
    assert client.get(f"/events/{event['id']}").status_code == 404
    assert {"/query", "/update"} <= set(sparql_server.requests)
    # The server holds the record, not the API process.
    assert len(list(sparql_server.store.named_graphs())) == 0


def test_http_store_reads_and_writes_records(sparql_server):
    store = SparqlHttpStore(sparql_server.url)
    records = EventRepository(store)
    doc = event_to_jsonld(
        server_event(
            {
                "name": "Kış Konseri",
                "starts_at": "2027-01-10T17:00:00Z",
                "ends_at": "2027-01-10T20:00:00Z",
                "capacity": 50,
                "price": 0,
                "currency": "TRY",
                "resale_cap": 0,
            }
        )
    )
    assert records.save(doc) == doc["id"]
    assert doc["id"] in store and "https://nope.example/x" not in store and 5 not in store
    assert jsonld_to_event(records.get("bahar-senligi-2027"))["price"] == 0
    assert records.ids() == ["bahar-senligi-2027"]
    assert store.ask("ASK { GRAPH ?g { ?s ?p ?o } }") is True
    assert len(store.construct("CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ?g { ?s ?p ?o } }")) > 5
    assert records.delete("bahar-senligi-2027") is True
    assert records.delete("bahar-senligi-2027") is False
    with pytest.raises(ValueError):
        store.select("ASK { ?s ?p ?o }")
    with pytest.raises(ValueError):
        store.put({"id": "urn:not-http"})


def test_server_errors_and_outages_are_store_unavailable(sparql_server):
    with pytest.raises(StoreUnavailableError, match="400"):
        SparqlHttpStore(sparql_server.url).select("SELECT nonsense")
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        closed_port = probe.getsockname()[1]
    with pytest.raises(StoreUnavailableError, match="unreachable"):
        SparqlHttpStore(f"http://127.0.0.1:{closed_port}", timeout=1).select("SELECT * {}")


def test_api_answers_503_when_oxigraph_is_down(monkeypatch, event_input):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        closed_port = probe.getsockname()[1]
    monkeypatch.setenv("OXIGRAPH_URL", f"http://127.0.0.1:{closed_port}")
    client = TestClient(create_app(), headers=ORGANIZER)
    for response in (client.get("/events"), client.post("/events", json=event_input)):
        assert response.status_code == 503
        body = response.json()
        assert body["code"] == "store_unavailable" and errors(PROBLEM, body) == []
        assert response.headers["retry-after"] == "2"  # API-06: a passing outage


def test_store_from_env_picks_the_backend(tmp_path):
    assert isinstance(store_from_env({}), TicketStore)
    assert isinstance(store_from_env({"OXIGRAPH_URL": "http://oxigraph:7878"}), SparqlHttpStore)
    on_disk = store_from_env({"OXIGRAPH_PATH": str(tmp_path / "db")})
    assert isinstance(on_disk, TicketStore) and on_disk.path is not None
    with pytest.raises(ValueError):
        SparqlHttpStore("ftp://x")
