"""API-10: /gate/challenge and /gate/verify against the shared v1 vectors."""

from __future__ import annotations

import copy
import json
from datetime import UTC, datetime
from pathlib import Path

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api import create_app
from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.message import (
    build_message,
    is_well_formed_response,
    message_digest,
    verify_signature,
)
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from ecdsa import SECP256k1, SigningKey
from ecdsa.util import sigencode_string_canonize
from fastapi.testclient import TestClient
from openapi_schemas import errors

CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
VECTORS = json.loads((CONTRACTS / "test-vectors" / "gate-v1.json").read_text())
CHALLENGE = "./schemas/gate-challenge.schema.json"
RESULT = "./schemas/gate-response.schema.json#/$defs/GateVerifyResult"
PROBLEM = "./schemas/error.schema.json"
EVENT = {
    "name": "Spring Fest 2027",
    "starts_at": "2027-05-14T18:00:00Z",
    "ends_at": "2027-05-14T23:00:00Z",
    "capacity": 300,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 25000,
}


class Clock:
    def __init__(self, now: int) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class Gate:
    """App with one event, the vector's ticket seeded, and a controllable clock/nonce."""

    def __init__(self, vector: dict) -> None:
        self.vector = vector
        self.response = copy.deepcopy(vector["response"])
        challenge = vector["challenge"]
        self.clock = Clock(challenge["issued_at"])
        self.nonces = iter([challenge["nonce"]])
        self.challenges = ChallengeStore(token=lambda: next(self.nonces))
        self.tickets = InMemoryTicketRepository()
        self.tickets.add(
            ticket_id=self.response["ticket_id"],
            event_id=self.response["event_id"],
            outpoint=self.response["outpoint"],
            holder_pubkey=self.response["pubkey"],
        )
        self.client = TestClient(
            create_app(tickets=self.tickets, challenges=self.challenges, clock=self.clock),
            headers=gate_headers(challenge["gate_id"]),
        )
        created = self.client.post("/events", json=EVENT, headers=ORGANIZER).json()
        assert created["id"] == challenge["event_id"]

    def challenge(self) -> dict:
        body = {
            "event_id": self.vector["challenge"]["event_id"],
            "gate_id": self.vector["challenge"]["gate_id"],
        }
        response = self.client.post("/gate/challenge", json=body)
        assert response.status_code == 201
        return response.json()

    def verify(self, body: dict | None = None) -> dict:
        response = self.client.post("/gate/verify", json=body or self.response)
        assert response.status_code == 200, response.text
        result = response.json()
        assert errors(RESULT, result) == []
        return result


@pytest.fixture(params=VECTORS["valid"], ids=lambda v: v["description"])
def gate(request) -> Gate:
    return Gate(request.param)


def test_challenge_matches_schema_and_vector(gate):
    challenge = gate.challenge()
    assert errors(CHALLENGE, challenge) == []
    assert challenge == gate.vector["challenge"]


def test_valid_response_is_accepted_once(gate):
    gate.challenge()
    gate.clock.now += 10
    result = gate.verify()
    assert result["result"] == "accepted"
    assert result["ticket_id"] == gate.response["ticket_id"]
    assert "reason" not in result
    assert gate.tickets.get(gate.response["ticket_id"])["status"] == "used"
    # Same response again: the nonce is spent.
    assert gate.verify()["reason"] == "nonce_reused"


def test_second_entry_with_a_fresh_challenge_is_already_used(gate):
    gate.challenge()
    first = gate.verify()
    assert first["result"] == "accepted"
    # The gate issues a new challenge; the wallet signs it with the same key.
    gate.nonces = iter(["11" * 32])
    fresh = gate.challenge()
    assert fresh["nonce"] == "11" * 32
    signed = {**gate.response, "nonce": fresh["nonce"]}
    key = SigningKey.from_string(bytes.fromhex(gate.vector["privkey_test_only"]), curve=SECP256k1)
    signed["sig"] = key.sign_digest_deterministic(
        message_digest(signed), sigencode=sigencode_string_canonize
    ).hex()
    result = gate.verify(signed)
    assert result == {
        "result": "rejected",
        "ticket_id": gate.response["ticket_id"],
        "reason": "already_used",
        "first_checkin_at": first["first_checkin_at"],
    }


def test_first_checkin_time_comes_from_the_clock(gate):
    gate.challenge()
    gate.clock.now = gate.vector["challenge"]["issued_at"] + 30
    result = gate.verify()
    expected = datetime.fromtimestamp(gate.clock.now, UTC).isoformat().replace("+00:00", "Z")
    assert result["first_checkin_at"] == expected
    assert gate.tickets.get(gate.response["ticket_id"])["checked_in_at"] == expected


@pytest.mark.parametrize("invalid", VECTORS["invalid"], ids=lambda v: v["description"])
def test_invalid_vectors_are_rejected_with_the_expected_reason(invalid):
    # The vectors cover the stateless steps (1, 2, 6). Issue the challenge with
    # the vector's own nonce so the stateful steps 3-5 pass and step 6 decides.
    gate = Gate(VECTORS["valid"][0])
    nonce = invalid["response"].get("nonce", "")
    if len(nonce) == 64:
        gate.nonces = iter([nonce])
    gate.challenge()
    assert gate.verify(invalid["response"])["reason"] == invalid["expected_reason"]
    assert gate.tickets.get(gate.response["ticket_id"])["status"] == "assigned"


@pytest.mark.parametrize(
    ("offset", "reason"),
    [(-1, "challenge_expired"), (0, None), (60, None), (61, "challenge_expired")],
)
def test_expiry_window(gate, offset, reason):
    gate.challenge()
    gate.clock.now = gate.vector["challenge"]["issued_at"] + offset
    result = gate.verify()
    assert result.get("reason") == reason


def test_unknown_nonce(gate):
    # No challenge issued: the signed response's nonce is not ours.
    assert gate.verify()["reason"] == "unknown_nonce"


@pytest.mark.parametrize("field", ["event_id", "gate_id"])
def test_nonce_is_bound_to_its_event_and_gate(gate, field):
    gate.challenge()
    other_gate = "south_2" if gate.response["gate_id"] == "north-1" else "north-1"
    other = {**gate.response, field: other_gate if field == "gate_id" else "other"}
    # The other gate's own token: its nonce lookup still finds nothing.
    gate.client.headers.update(gate_headers(other["gate_id"]))
    assert gate.verify(other)["reason"] == "unknown_nonce"


def test_nonce_is_burned_even_if_a_later_check_fails(gate):
    gate.challenge()
    tampered = {**gate.response, "sig": "00" * 32 + gate.response["sig"][64:]}
    assert gate.verify(tampered)["reason"] == "bad_signature"
    assert gate.verify()["reason"] == "nonce_reused"


@pytest.mark.parametrize(
    "change",
    [
        lambda t: t.update(holder_pubkey="02" + "77" * 32),
        lambda t: t.update(outpoint="ee" * 32 + ":0"),
        lambda t: t.update(event_id="another-event"),
    ],
    ids=["new holder", "moved output", "other event"],
)
def test_only_the_current_holder_gets_in(gate, change):
    ticket = gate.tickets.get(gate.response["ticket_id"])
    change(ticket)
    gate.tickets.update(gate.response["ticket_id"], **ticket)
    gate.challenge()
    assert gate.verify()["reason"] == "not_holder"


def test_unknown_ticket_is_not_holder(gate):
    gate.challenge()
    body = {**gate.response, "ticket_id": "99" * 32 + ":0"}
    assert gate.verify(body)["reason"] == "not_holder"


def test_void_ticket(gate):
    gate.tickets.update(gate.response["ticket_id"], status="void")
    gate.challenge()
    assert gate.verify()["reason"] == "ticket_void"


def test_lifetime_over_120s_is_rejected(gate):
    gate.challenge()
    body = {**gate.response, "expires_at": gate.response["issued_at"] + 121}
    assert gate.verify(body)["reason"] == "challenge_expired"


@pytest.mark.parametrize(
    "body",
    [[], "x", {}, {"ticket_id": "nope"}, {"ticket_id": 5}],
    ids=["list", "string", "empty", "bad ticket_id", "number ticket_id"],
)
def test_requests_without_a_ticket_id_are_422(body):
    client = TestClient(create_app(), headers=gate_headers())
    response = client.post("/gate/verify", json=body)
    assert response.status_code == 422
    assert errors(PROBLEM, response.json()) == []


@pytest.mark.parametrize(
    ("body", "fields"),
    [
        ({}, {"/event_id": "required", "/gate_id": "required"}),
        ({"event_id": "x", "gate_id": "bad gate"}, {"/gate_id": "invalid"}),
        ({"event_id": "x", "gate_id": "g", "extra": 1}, {"/extra": "unknown_field"}),
        ([], {"": "invalid_body"}),
    ],
)
def test_challenge_request_validation(body, fields):
    response = TestClient(create_app(), headers=gate_headers()).post("/gate/challenge", json=body)
    assert response.status_code == 422
    assert {e["field"]: e["code"] for e in response.json()["errors"]} == fields


def test_challenge_for_unknown_event_is_404():
    response = TestClient(create_app(), headers=gate_headers()).post(
        "/gate/challenge", json={"event_id": "nope", "gate_id": "north-1"}
    )
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []


def test_challenges_are_random_and_short_lived():
    store = ChallengeStore()
    a = store.issue("e", "g", 1000)
    b = store.issue("e", "g", 1000)
    assert a["nonce"] != b["nonce"]
    assert a["expires_at"] - a["issued_at"] == 60
    assert errors(CHALLENGE, a) == []
    with pytest.raises(ValueError):
        ChallengeStore(lifetime_s=121)


def test_old_challenges_are_forgotten():
    store = ChallengeStore()
    store.issue("e", "g", 1000)
    store.issue("e", "g", 1000 + 60 + 121)
    assert len(store) == 1


def test_message_helpers_match_the_vectors():
    for vector in VECTORS["valid"]:
        response = vector["response"]
        assert build_message(response).hex() == vector["message_hex"]
        assert message_digest(response).hex() == vector["digest_hex"]
        assert is_well_formed_response(response)
        assert verify_signature(response["pubkey"], response["sig"], response)


@pytest.mark.parametrize(
    "change",
    [
        {"event_id": "spring-fest-2027\n"},
        {"v": True},
        {"issued_at": True},
        {"issued_at": 1.5},
        {"pubkey": "04" + "aa" * 32},
        {"sig": "AA" * 64},
        {"extra": 1},
    ],
)
def test_malformed_shapes(change):
    response = {**VECTORS["valid"][0]["response"], **change}
    assert not is_well_formed_response(response)


def test_signature_checks_never_raise():
    response = VECTORS["valid"][0]["response"]
    assert not verify_signature("02" + "00" * 32, response["sig"], response)  # not on curve
    assert not verify_signature(response["pubkey"], "00" * 64, response)
    assert not verify_signature(response["pubkey"], "zz", response)
