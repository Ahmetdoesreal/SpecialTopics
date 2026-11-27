"""WALLET-09: the API verifies what the wallet signs.

``contracts/test-vectors/wallet-gate-v1.json`` is made by the wallet's own code
(``contracts/tools/gen_wallet_vectors.mjs``; tests/wallet/contractVectors.test.js
checks it is current). Every answer in it goes through the real ``/gate/verify``
of an app that issued that challenge and holds that ticket: accepted once, then
refused as a reused nonce; tampered copies get the API's reasons. The compact QR
text of each case is decoded here too, independently of the JavaScript codec.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from api_auth import ORGANIZER, bearer, registry
from campus_tickets_api import create_app
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.message import build_message, verify_signature
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from fastapi.testclient import TestClient
from openapi_schemas import errors

CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
VECTORS = json.loads((CONTRACTS / "test-vectors" / "wallet-gate-v1.json").read_text())
RESULT = "./schemas/gate-response.schema.json#/$defs/GateVerifyResult"
GATE_TOKEN = "test-gate-wallet-vectors"
BASE45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:"
EVENT = {
    "name": "set below",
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
    """An app that issued the case's challenge and holds its ticket for the wallet's key."""

    def __init__(self, case: dict) -> None:
        challenge = case["challenge"]
        self.case = case
        self.clock = Clock(challenge["issued_at"])
        events = InMemoryEventRepository()
        events._unique_id = lambda _name: challenge["event_id"]  # any id the format allows
        tickets = InMemoryTicketRepository()
        tickets.add(
            ticket_id=case["ticket"]["id"],
            event_id=challenge["event_id"],
            outpoint=case["ticket"]["outpoint"],
            holder_pubkey=VECTORS["pubkey"],
        )
        nonces = iter([challenge["nonce"]])
        window = challenge["expires_at"] - challenge["issued_at"]  # 1..120 s, as configured
        tokens = registry()  # the vectors' gate ids are their own devices
        tokens.add_token("gate", challenge["gate_id"], GATE_TOKEN)
        self.client = TestClient(
            create_app(
                events,
                tickets=tickets,
                challenges=ChallengeStore(lifetime_s=window, token=lambda: next(nonces)),
                clock=self.clock,
                tokens=tokens,
            ),
            headers=bearer(GATE_TOKEN),
        )
        created = self.client.post("/events", json=EVENT, headers=ORGANIZER)
        assert created.status_code == 201, created.text
        issued = self.client.post(
            "/gate/challenge",
            json={"event_id": challenge["event_id"], "gate_id": challenge["gate_id"]},
        )
        assert issued.status_code == 201, issued.text
        self.issued = issued.json()

    def verify(self, body: dict) -> dict:
        response = self.client.post("/gate/verify", json=body)
        assert response.status_code == 200, response.text
        result = response.json()
        assert errors(RESULT, result) == []
        return result


CASES = [pytest.param(case, id=case["description"]) for case in VECTORS["cases"]]


def test_the_vectors_are_the_wallets():
    assert VECTORS["format"] == "gate-message-v1"
    assert VECTORS["path"] == "m/84'/1'/0'/0/0"
    assert len(VECTORS["cases"]) >= 6
    assert {case["response"]["pubkey"] for case in VECTORS["cases"]} == {VECTORS["pubkey"]}


@pytest.mark.parametrize("case", CASES)
def test_the_api_issues_the_same_challenge(case):
    gate = Gate(case)
    issued = dict(gate.issued)
    expected = case["challenge"]
    assert issued == expected


@pytest.mark.parametrize("case", CASES)
def test_the_api_accepts_the_wallets_answer_once(case):
    gate = Gate(case)
    response = case["response"]
    first = gate.verify(response)
    assert first == {**first, "result": "accepted", "ticket_id": response["ticket_id"]}
    again = gate.verify(response)
    assert (again["result"], again["reason"]) == ("rejected", "nonce_reused")


@pytest.mark.parametrize("case", CASES)
def test_the_wallets_signature_verifies_in_python(case):
    response = case["response"]
    assert verify_signature(response["pubkey"], response["sig"], response)
    assert build_message(response).decode().startswith("version=1\nevent_id=")


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (
            lambda r: r.update(sig=r["sig"][:-2] + ("00" if r["sig"][-2:] != "00" else "01")),
            "bad_signature",
        ),
        (lambda r: r.update(nonce="ab" * 32), None),  # another nonce: unknown here
        (lambda r: r.update(v=2), "unsupported_version"),
        (lambda r: r.update(pubkey=r["pubkey"].upper()), "malformed"),
    ],
    ids=["flipped signature byte", "other nonce", "version 2", "upper-case public key"],
)
def test_tampered_answers_get_the_apis_reasons(change, reason):
    case = VECTORS["cases"][0]
    gate = Gate(case)
    body = copy.deepcopy(case["response"])
    change(body)
    result = gate.verify(body)
    assert result["result"] == "rejected"
    if reason is not None:
        assert result["reason"] == reason
    else:
        assert result["reason"] in {"unknown_nonce", "nonce_reused"}


def base45_decode(text: str) -> bytes:
    values = [BASE45.index(char) for char in text]
    out = bytearray()
    for i in range(0, len(values), 3):
        chunk = values[i : i + 3]
        if len(chunk) == 3:
            n = chunk[0] + chunk[1] * 45 + chunk[2] * 2025
            out += n.to_bytes(2, "big")
        else:
            out.append(chunk[0] + chunk[1] * 45)
    return bytes(out)


@pytest.mark.parametrize("case", CASES)
def test_the_compact_qr_text_carries_the_answer(case):
    """contracts/gate-message-v1.md section 7, read without the wallet's code."""
    text = case["qr_text"]
    assert text.startswith("CTG1:")
    raw = base45_decode(text[5:])
    assert len(raw) == 201
    response = case["response"]

    def outpoint(at: int) -> str:
        return f"{raw[at : at + 32].hex()}:{int.from_bytes(raw[at + 32 : at + 36], 'big')}"

    assert raw[0:32].hex() == response["nonce"]
    assert outpoint(32) == response["ticket_id"]
    assert outpoint(68) == response["outpoint"]
    assert raw[104:137].hex() == response["pubkey"]
    assert raw[137:201].hex() == response["sig"]
