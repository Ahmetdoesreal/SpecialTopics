"""API-04: mint 300 tickets through the mock chain, list them and assign one to a buyer."""

from __future__ import annotations

import json
import threading
from datetime import UTC, datetime
from pathlib import Path

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import (
    BLOCK_INTERVAL_S,
    LOCK_MARGIN_BLOCKS,
    ChainError,
    MockChain,
    lock_height_for,
)
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from fastapi.testclient import TestClient
from openapi_schemas import errors
from test_contract_conformance import app_operations, contract_operations

CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
MINT_JOB = "#/components/schemas/MintJob"
TICKET = "#/components/schemas/Ticket"
PROBLEM = "./schemas/error.schema.json"
BUYER = "02" + "ab" * 32
OTHER = "03" + "cd" * 32
NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def api(chain) -> TestClient:
    return TestClient(create_app(chain=chain, clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def event(api, event_input) -> dict:
    response = api.post("/events", json=event_input)
    assert response.status_code == 201
    return response.json()


@pytest.fixture
def minted(api, event) -> dict:
    response = api.post(f"/events/{event['id']}/mint")
    assert response.status_code == 202
    return api.get(f"/events/{event['id']}").json()


def ticket_list(api, **params) -> list[dict]:
    response = api.get("/tickets", params=params)
    assert response.status_code == 200
    return response.json()


# --- Contract ----------------------------------------------------------------


def test_mint_and_ticket_operations_match_the_contract():
    paths = ("/events/{event_id}/mint", "/tickets", "/tickets/{ticket_id}")
    paths += ("/tickets/{ticket_id}/assign",)
    assert contract_operations(paths).items() <= app_operations().items()


# --- Minting -----------------------------------------------------------------


def test_mint_returns_a_pending_job_and_creates_300_tickets(api, chain, event):
    response = api.post(f"/events/{event['id']}/mint")
    assert response.status_code == 202
    job = response.json()
    assert errors(MINT_JOB, job) == []
    assert job == {"event_id": event["id"], "status": "pending", "ticket_count": 300, "txid": None}

    # The background task has run once the TestClient returns.
    after = api.get(f"/events/{event['id']}").json()
    assert after["status"] == "minted"
    assert after["mint_txid"] == chain.transactions[0]
    finished = api.app.state.mint.job(event["id"])
    assert finished["status"] == "confirmed"
    assert finished["txid"] == after["mint_txid"]
    assert errors(MINT_JOB, finished) == []

    tickets = ticket_list(api, event_id=event["id"])
    assert len(tickets) == 300
    assert [t["id"] for t in tickets] == sorted(f"{after['mint_txid']}:{v}" for v in range(300))
    for ticket in tickets:
        assert errors(TICKET, ticket) == []
        assert ticket["status"] == "unassigned"
        assert ticket["outpoint"] == ticket["id"]
        assert ticket["holder_pubkey"] is None
        assert ticket["iri"].endswith(f"/ticket/{ticket['id']}")
    assert len(chain.unspent) == 300


def test_mint_follows_capacity(api, event_input):
    event = api.post("/events", json={**event_input, "capacity": 7}).json()
    api.post(f"/events/{event['id']}/mint")
    assert len(ticket_list(api, event_id=event["id"])) == 7


def test_mint_is_only_for_drafts(api, minted):
    response = api.post(f"/events/{minted['id']}/mint")
    assert response.status_code == 409
    assert response.json()["code"] == "event_not_draft"
    assert errors(PROBLEM, response.json()) == []
    assert len(ticket_list(api)) == 300  # no second batch


def test_minted_event_is_locked(api, minted, event_input):
    assert api.put(f"/events/{minted['id']}", json=event_input).status_code == 409
    assert api.delete(f"/events/{minted['id']}").status_code == 409


def test_mint_unknown_event_is_404(api):
    response = api.post("/events/nope/mint")
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []


def test_failed_mint_returns_the_event_to_draft(api, chain, event):
    chain.fail_mint = True
    assert api.post(f"/events/{event['id']}/mint").status_code == 202
    assert api.app.state.mint.job(event["id"])["status"] == "failed"
    after = api.get(f"/events/{event['id']}").json()
    assert (after["status"], after["mint_txid"]) == ("draft", None)
    assert ticket_list(api) == []
    # It can be retried once the chain works again.
    chain.fail_mint = False
    api.post(f"/events/{event['id']}/mint")
    assert api.get(f"/events/{event['id']}").json()["status"] == "minted"


def test_failure_after_broadcast_clears_the_txid(api, chain, event, monkeypatch):
    def unconfirmed(txid):
        raise ChainError("dropped from mempool")

    monkeypatch.setattr(chain, "wait_confirmed", unconfirmed)
    api.post(f"/events/{event['id']}/mint")
    job = api.app.state.mint.job(event["id"])
    assert job["status"] == "failed"
    assert job["txid"] is not None  # the job remembers what was broadcast
    assert api.get(f"/events/{event['id']}").json()["mint_txid"] is None


def test_mint_is_claimed_once_under_concurrency(event_input):
    app = create_app(chain=MockChain())
    client = TestClient(app, headers=ORGANIZER)
    event_id = client.post("/events", json=event_input).json()["id"]
    barrier = threading.Barrier(8)
    results = []

    def start():
        barrier.wait()
        try:
            app.state.mint.start(event_id)
            results.append("ok")
        except Exception as exc:  # noqa: BLE001
            results.append(type(exc).__name__)

    threads = [threading.Thread(target=start) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert results.count("ok") == 1
    assert set(results) == {"ok", "EventNotMintableError"}


# --- Listing and reading ------------------------------------------------------


def test_list_filters(api, minted, event_input):
    other = api.post("/events", json={**event_input, "capacity": 2}).json()
    api.post(f"/events/{other['id']}/mint")
    assert len(ticket_list(api)) == 302
    assert len(ticket_list(api, event_id=other["id"])) == 2
    assert ticket_list(api, event_id="missing") == []
    first = ticket_list(api, event_id=other["id"])[0]
    api.post(f"/tickets/{first['id']}/assign", json={"holder_pubkey": BUYER})
    mine = ticket_list(api, holder_pubkey=BUYER)
    assert [t["id"] for t in mine] == [first["id"]]
    assert ticket_list(api, holder_pubkey=BUYER, event_id=minted["id"]) == []


@pytest.mark.parametrize(
    ("params", "field"),
    [
        ({"event_id": "bad id"}, "event_id"),
        ({"holder_pubkey": "04" + "aa" * 32}, "holder_pubkey"),
        ({"holder_pubkey": BUYER.upper()}, "holder_pubkey"),
    ],
)
def test_list_rejects_malformed_filters(api, params, field):
    response = api.get("/tickets", params=params)
    assert response.status_code == 422
    assert errors(PROBLEM, response.json()) == []
    assert [e["field"] for e in response.json()["errors"]] == [field]


def test_get_ticket(api, minted):
    ticket_id = f"{minted['mint_txid']}:42"
    response = api.get(f"/tickets/{ticket_id}")
    assert response.status_code == 200
    assert response.json()["id"] == ticket_id
    assert errors(TICKET, response.json()) == []


@pytest.mark.parametrize("ticket_id", ["ff" * 32 + ":0", "not-an-outpoint"])
def test_get_unknown_ticket_is_404(api, minted, ticket_id):
    response = api.get(f"/tickets/{ticket_id}")
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []


# --- Assignment -----------------------------------------------------------------


def test_assign_moves_the_output_to_the_buyer(api, chain, minted, event_input):
    ticket_id = f"{minted['mint_txid']}:5"
    response = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER})
    assert response.status_code == 200
    ticket = response.json()
    assert errors(TICKET, ticket) == []
    assert ticket["id"] == ticket_id  # the ticket id never changes
    assert ticket["outpoint"] != ticket_id
    assert ticket["outpoint"].endswith(":0")
    assert (ticket["status"], ticket["holder_pubkey"], ticket["transfer_count"]) == (
        "assigned",
        BUYER,
        0,  # the first assignment is not a transfer
    )
    ends = datetime.fromisoformat(event_input["ends_at"]).timestamp()
    assert ticket["lock_height"] == lock_height_for(chain.height, NOW, ends)
    assert ticket_id not in chain.unspent
    assert chain.unspent[ticket["outpoint"]] == {
        "holder": BUYER,
        "lock_height": ticket["lock_height"],
    }
    single = api.get(f"/tickets/{ticket_id}").json()
    assert [entry["kind"] for entry in single.pop("history")] == ["mint", "assignment"]
    assert single == ticket


def test_lock_margin_matches_the_bitcoin_params():
    params = json.loads((CONTRACTS / "bitcoin-params.json").read_text())
    assert LOCK_MARGIN_BLOCKS == params["cltv"]["default_delta_blocks"]


def test_lock_height_is_the_margin_after_the_event():
    assert lock_height_for(100, 0, 6000) == 100 + 10 + LOCK_MARGIN_BLOCKS
    assert lock_height_for(100, 0, 6001) == 100 + 11 + LOCK_MARGIN_BLOCKS
    # Event already over: only the margin.
    assert lock_height_for(100, 10_000, 0) == 100 + LOCK_MARGIN_BLOCKS
    assert BLOCK_INTERVAL_S == 600


def test_assign_twice_is_409(api, minted):
    ticket_id = f"{minted['mint_txid']}:0"
    api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER})
    response = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": OTHER})
    assert response.status_code == 409
    assert response.json()["code"] == "ticket_not_unassigned"
    assert errors(PROBLEM, response.json()) == []
    assert api.get(f"/tickets/{ticket_id}").json()["holder_pubkey"] == BUYER


@pytest.mark.parametrize("status", ["used", "void"])
def test_used_or_void_tickets_cannot_be_assigned(api, minted, status):
    ticket_id = f"{minted['mint_txid']}:1"
    api.app.state.tickets.update(ticket_id, status=status)
    response = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER})
    assert response.status_code == 409


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({}, {"/holder_pubkey": "required"}),
        ({"holder_pubkey": "04" + "aa" * 32}, {"/holder_pubkey": "invalid_pubkey"}),
        ({"holder_pubkey": BUYER.upper()}, {"/holder_pubkey": "invalid_pubkey"}),
        ({"holder_pubkey": 5}, {"/holder_pubkey": "invalid_pubkey"}),
        ({"holder_pubkey": BUYER, "price": 1}, {"/price": "unknown_field"}),
        ([BUYER], {"": "invalid_body"}),
    ],
)
def test_assign_validates_the_body(api, minted, body, expected):
    ticket_id = f"{minted['mint_txid']}:2"
    response = api.post(f"/tickets/{ticket_id}/assign", json=body)
    assert response.status_code == 422
    assert errors(PROBLEM, response.json()) == []
    assert {e["field"]: e["code"] for e in response.json()["errors"]} == expected
    assert api.get(f"/tickets/{ticket_id}").json()["status"] == "unassigned"


def test_assign_unknown_ticket_is_404_even_with_a_bad_body(api):
    response = api.post(f"/tickets/{'ff' * 32}:0/assign", json={})
    assert response.status_code == 404


def test_chain_failure_leaves_the_ticket_unassigned(api, chain, minted):
    chain.fail_assign = True
    ticket_id = f"{minted['mint_txid']}:3"
    response = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER})
    assert response.status_code == 502
    assert response.json()["code"] == "chain_error"
    assert errors(PROBLEM, response.json()) == []
    ticket = api.get(f"/tickets/{ticket_id}").json()
    assert (ticket["status"], ticket["outpoint"]) == ("unassigned", ticket_id)


def test_concurrent_assignments_move_the_ticket_once(api, chain, minted):
    ticket_id = f"{minted['mint_txid']}:4"
    barrier = threading.Barrier(6)
    codes = []

    def assign(n):
        barrier.wait()
        key = "02" + f"{n:02x}" * 32
        codes.append(
            api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": key}).status_code
        )

    threads = [threading.Thread(target=assign, args=(n,)) for n in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(codes) == [200] + [409] * 5
    assert len(chain.transactions) == 2  # mint + one assignment


def test_assigned_ticket_gets_through_the_gate_flow_state(api, minted):
    """The gate (API-10) reads the same repository: holder and outpoint are current."""
    ticket_id = f"{minted['mint_txid']}:9"
    assigned = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER}).json()
    stored = api.app.state.tickets.get(ticket_id)
    assert (stored["holder_pubkey"], stored["outpoint"]) == (BUYER, assigned["outpoint"])


# --- Mock chain ----------------------------------------------------------------


def test_mock_chain_is_deterministic_and_tracks_outputs():
    a, b = MockChain(), MockChain()
    assert a.mint("e", 3) == b.mint("e", 3)
    assert a.mint("e", 3).txid != a.transactions[0]  # a second mint gets a new txid
    with pytest.raises(ChainError):
        a.mint("e", 0)
    with pytest.raises(ChainError):
        a.assign("ff" * 32 + ":0", BUYER, 1)
    with pytest.raises(ChainError):
        a.wait_confirmed("00" * 32)


def test_ticket_repository_is_shared_with_the_app():
    tickets = InMemoryTicketRepository()
    app = create_app(tickets=tickets)
    assert app.state.mint.tickets is tickets
