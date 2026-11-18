"""API-11: gate nonces and check-ins in the shared store, UTXO ownership on chain, < 2 s."""

from __future__ import annotations

import socket
import threading
import time
from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api import create_app
from campus_tickets_api.chain import BitcoindChain, MockChain
from campus_tickets_api.gate.challenges import StoredChallenges
from campus_tickets_api.gate.message import message_digest
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_data import CheckInLog, NonceStore, TicketStore
from ecdsa import SECP256k1, SigningKey
from ecdsa.util import sigencode_string_canonize
from fastapi.testclient import TestClient
from openapi_schemas import errors

RESULT = "./schemas/gate-response.schema.json#/$defs/GateVerifyResult"
NOW = int(datetime(2027, 5, 14, 18, 30, tzinfo=UTC).timestamp())
KEY = SigningKey.from_secret_exponent(0xC0FFEE, curve=SECP256k1)  # TEST ONLY
HOLDER = KEY.get_verifying_key().to_string("compressed").hex()


def sign(challenge: dict, ticket: dict) -> dict:
    fields = {
        "event_id": challenge["event_id"],
        "gate_id": challenge["gate_id"],
        "ticket_id": ticket["id"],
        "outpoint": ticket["outpoint"],
        "nonce": challenge["nonce"],
        "issued_at": challenge["issued_at"],
        "expires_at": challenge["expires_at"],
    }
    sig = KEY.sign_digest_deterministic(message_digest(fields), sigencode=sigencode_string_canonize)
    return {"v": 1, "type": "gate-response", **fields, "pubkey": HOLDER, "sig": sig.hex()}


class Worker:
    """One API process: its own app (and in-memory state), the shared store and chain."""

    def __init__(self, store, chain, clock):
        self.app = create_app(store=store, chain=chain, clock=clock)
        self.client = TestClient(self.app)

    def challenge(self, event_id, gate_id="north-1"):
        response = self.client.post(
            "/gate/challenge",
            json={"event_id": event_id, "gate_id": gate_id},
            headers=gate_headers(gate_id),
        )
        assert response.status_code == 201, response.text
        return response.json()

    def verify(self, body):
        response = self.client.post(
            "/gate/verify", json=body, headers=gate_headers(body["gate_id"])
        )
        assert response.status_code == 200, response.text
        result = response.json()
        assert errors(RESULT, result) == []
        return result


@pytest.fixture
def store() -> TicketStore:
    return TicketStore()


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def clock():
    return lambda: NOW


@pytest.fixture
def worker(store, chain, clock) -> Worker:
    return Worker(store, chain, clock)


@pytest.fixture
def ticket(worker, event_input) -> dict:
    api = TestClient(worker.app, headers=ORGANIZER)
    event_input.update(starts_at="2027-05-14T18:00:00Z", ends_at="2027-05-14T23:00:00Z")
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint")
    first = api.get("/tickets", params={"event_id": event_id}).json()[0]
    return api.post(f"/tickets/{first['id']}/assign", json={"holder_pubkey": HOLDER}).json()


def test_the_default_app_keeps_nonces_and_check_ins_in_the_store(store, worker, ticket):
    assert isinstance(worker.app.state.challenges, StoredChallenges)
    challenge = worker.challenge(ticket["event_id"])
    assert NonceStore(store).get(challenge["nonce"]) is not None
    result = worker.verify(sign(challenge, ticket))
    assert result == {
        "result": "accepted",
        "ticket_id": ticket["id"],
        "first_checkin_at": "2027-05-14T18:30:00Z",
    }
    assert NonceStore(store).is_consumed(challenge["nonce"])
    stored = CheckInLog(store).get(ticket["id"])
    assert (stored.gate_id, stored.holder_pubkey) == ("north-1", HOLDER)
    assert worker.verify(sign(challenge, ticket))["reason"] == "nonce_reused"
    assert worker.client.get(f"/tickets/{ticket['id']}").json()["status"] == "used"


def test_a_nonce_is_single_use_across_workers(store, chain, clock, worker, ticket):
    other = Worker(store, chain, clock)
    challenge = worker.challenge(ticket["event_id"])
    response = sign(challenge, ticket)
    # Worker B never saw the challenge but shares the store: it accepts once.
    other.app.state.tickets = worker.app.state.tickets
    assert other.verify(response)["result"] == "accepted"
    assert worker.verify(response)["reason"] == "nonce_reused"


def test_two_gates_one_ticket_one_entry(store, chain, clock, worker, ticket):
    south = Worker(store, chain, clock)
    south.app.state.tickets = worker.app.state.tickets
    responses = {
        "north-1": (worker, sign(worker.challenge(ticket["event_id"], "north-1"), ticket)),
        "south_2": (south, sign(south.challenge(ticket["event_id"], "south_2"), ticket)),
    }
    barrier = threading.Barrier(2)
    results = {}

    def at(gate):
        app, body = responses[gate]
        barrier.wait()
        results[gate] = app.verify(body)

    threads = [threading.Thread(target=at, args=(gate,)) for gate in responses]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    outcomes = sorted(r["result"] for r in results.values())
    assert outcomes == ["accepted", "rejected"]
    loser = next(r for r in results.values() if r["result"] == "rejected")
    assert loser["reason"] == "already_used"
    assert loser["first_checkin_at"] == "2027-05-14T18:30:00Z"
    assert CheckInLog(store).count() == 1


def test_an_output_spent_on_chain_is_not_the_presenters(chain, worker, ticket):
    chain.spent.add(ticket["outpoint"])  # moved on chain, the store has not caught up
    result = worker.verify(sign(worker.challenge(ticket["event_id"]), ticket))
    assert (result["result"], result["reason"]) == ("rejected", "not_holder")
    assert worker.client.get(f"/tickets/{ticket['id']}").json()["status"] == "assigned"


def test_an_unreachable_node_falls_back_to_the_store(chain, worker, ticket):
    chain.fail_lookup = True
    result = worker.verify(sign(worker.challenge(ticket["event_id"]), ticket))
    assert result["result"] == "accepted"


@pytest.fixture
def silent_node():
    """A TCP port that accepts connections and never answers (a hung bitcoind)."""
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(8)
    held = []
    stop = threading.Event()

    def accept():
        server.settimeout(0.1)
        while not stop.is_set():
            try:
                held.append(server.accept()[0])
            except OSError:
                pass

    thread = threading.Thread(target=accept, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.getsockname()[1]}"
    stop.set()
    thread.join()
    for conn in held:
        conn.close()
    server.close()


def test_verify_answers_within_two_seconds_even_with_a_hung_node(
    store, clock, silent_node, event_input
):
    mock = MockChain()
    real = BitcoindChain(
        wallet=None,
        club_pubkey="02" + "11" * 32,
        lookup=BitcoinRpc(silent_node, user="u", password="p", timeout=0.5),
    )
    # Mint and assign through the mock, then put the gate on the hung node.
    worker = Worker(store, mock, clock)
    api = TestClient(worker.app, headers=ORGANIZER)
    event_input.update(starts_at="2027-05-14T18:00:00Z", ends_at="2027-05-14T23:00:00Z")
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint")
    ticket_id = api.get("/tickets", params={"event_id": event_id}).json()[0]["id"]
    ticket = api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": HOLDER}).json()
    worker.app.state.chain = real
    body = sign(worker.challenge(event_id), ticket)

    started = time.monotonic()
    result = worker.verify(body)
    elapsed = time.monotonic() - started
    assert result["result"] == "accepted"
    assert elapsed < 2.0, f"gate verify took {elapsed:.2f}s"


def test_long_expired_nonces_are_swept(store, worker, ticket, monkeypatch):
    monkeypatch.setattr(StoredChallenges, "PURGE_EVERY", 2)
    nonces = NonceStore(store)
    old = nonces.issue(ticket["event_id"], "north-1", now=NOW - 10_000)
    worker.challenge(ticket["event_id"])
    worker.challenge(ticket["event_id"])  # second issue sweeps
    assert nonces.get(old.nonce) is None
    assert nonces.count() == 2
