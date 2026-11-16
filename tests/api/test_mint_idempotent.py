"""API-05: the mint is idempotent, and mints and assignments land in the PROV-O history."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import ChainError, MockChain
from fastapi.testclient import TestClient
from openapi_schemas import errors

NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()
BUYER = "02" + "ab" * 32
PROBLEM = "./schemas/error.schema.json"


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def api(chain) -> TestClient:
    return TestClient(create_app(chain=chain, clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def event_id(api, event_input) -> str:
    return api.post("/events", json=event_input).json()["id"]


def test_same_key_replays_the_job(api, chain, event_id):
    first = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "req-1"})
    again = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "req-1"})
    assert first.status_code == again.status_code == 202
    assert first.json()["status"] == "pending"  # the 202 is sent before the chain work
    assert again.json()["status"] == "confirmed"
    assert again.json()["txid"] == chain.transactions[0]
    assert len(chain.transactions) == 1
    assert len(api.get("/tickets", params={"event_id": event_id}).json()) == 300


def test_another_key_or_no_key_is_still_a_conflict(api, event_id):
    api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "req-1"})
    for headers in ({"Idempotency-Key": "req-2"}, {}):
        response = api.post(f"/events/{event_id}/mint", headers=headers)
        assert response.status_code == 409
        assert response.json()["code"] == "event_not_draft"


@pytest.mark.parametrize("key", ["", "has space", "x" * 129, "tab\there"])
def test_malformed_keys_are_422(api, event_id, key):
    response = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": key})
    assert response.status_code == 422
    assert errors(PROBLEM, response.json()) == []
    assert response.json()["errors"][0]["field"] == "Idempotency-Key"
    assert api.get(f"/events/{event_id}").json()["status"] == "draft"


@pytest.mark.parametrize("code", ["timeout", "unavailable"])
def test_an_unconfirmed_broadcast_is_resumed_not_minted_again(api, chain, event_id, code):
    real_wait = chain.wait_confirmed
    calls = []

    def slow(txid):
        calls.append(txid)
        if len(calls) == 1:
            raise ChainError("still in the mempool", code=code)
        real_wait(txid)

    chain.wait_confirmed = slow
    first = api.post(f"/events/{event_id}/mint")
    assert first.status_code == 202
    job = api.app.state.mint.job(event_id)
    assert job["status"] == "broadcast" and job["txid"] == chain.transactions[0]
    event = api.get(f"/events/{event_id}").json()
    assert (event["status"], event["mint_txid"]) == ("minting", job["txid"])
    assert api.get("/tickets", params={"event_id": event_id}).json() == []

    resumed = api.post(f"/events/{event_id}/mint")  # no key needed to resume
    assert resumed.status_code == 202
    assert resumed.json()["txid"] == job["txid"]
    assert calls == [job["txid"], job["txid"]]
    assert len(chain.transactions) == 1  # never broadcast twice
    assert api.app.state.mint.job(event_id)["status"] == "confirmed"
    assert api.get(f"/events/{event_id}").json()["status"] == "minted"
    assert len(api.get("/tickets", params={"event_id": event_id}).json()) == 300


def test_run_on_a_finished_job_does_nothing(api, chain, event_id):
    api.post(f"/events/{event_id}/mint")
    assert api.app.state.mint.run(event_id)["status"] == "confirmed"
    assert len(chain.transactions) == 1


def test_mint_and_assignment_are_written_as_prov_history(api, chain, event_id):
    api.post(f"/events/{event_id}/mint")
    txid = chain.transactions[0]
    provenance = api.app.state.provenance
    assert provenance.has_transaction(txid)
    (minted,) = provenance.history(f"{txid}:299")
    assert (minted.kind, minted.at) == ("mint", datetime.fromtimestamp(NOW, UTC))

    assigned = api.post(f"/tickets/{txid}:0/assign", json={"holder_pubkey": BUYER}).json()
    history = provenance.history(f"{txid}:0")
    assert [e.kind for e in history] == ["mint", "assignment"]
    assert str(history[-1].outpoint) == assigned["outpoint"]
    assert history[-1].holder_pubkey == BUYER
    assert history[0].spent


def test_a_ticket_without_recorded_mint_still_assigns(api, event_id):
    # Seeded straight into the repository (no mint graph): the move is logged, not a 500.
    ticket_id = "ee" * 32 + ":0"
    api.app.state.tickets.add(ticket_id=ticket_id, event_id=event_id)
    api.app.state.chain.unspent[ticket_id] = {"script": "p2wpkh-club"}
    response = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER})
    assert response.status_code == 200
    assert api.app.state.provenance.history(ticket_id) == []
