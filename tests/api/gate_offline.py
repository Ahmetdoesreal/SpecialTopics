"""A world for offline gate tests (API-12): an event with sold tickets whose holders'
private keys are known, gates that make their own challenges (GATE-08), and
wallets that sign them as the real wallet does (format v1, low-S)."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime

from api_auth import ORGANIZER, gate_headers, registry
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.gate.message import message_digest
from ecdsa import SECP256k1, SigningKey
from ecdsa.util import sigencode_string_canonize
from fastapi.testclient import TestClient

DOORS = int(datetime(2027, 5, 14, 18, tzinfo=UTC).timestamp())
SOLD = DOORS - 3 * 86400
EVENT = {
    "name": "Çevrimdışı Kapı",
    "starts_at": "2027-05-14T18:00:00Z",
    "ends_at": "2027-05-14T23:00:00Z",
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 25000,
}
GATES = ("north-1", "south_2")


class Clock:
    def __init__(self, now: int) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class Holder:
    def __init__(self, seed: int) -> None:
        self.key = SigningKey.from_secret_exponent(seed + 1000, curve=SECP256k1)
        self.pubkey = self.key.get_verifying_key().to_string("compressed").hex()

    def sign(self, fields: dict) -> str:
        digest = message_digest(fields)
        return self.key.sign_digest(digest, sigencode=sigencode_string_canonize).hex()


class OfflineWorld:
    def __init__(self, tickets: int = 4, *, registry_=None) -> None:
        self.clock = Clock(SOLD)
        self.chain = MockChain()
        self.app = create_app(chain=self.chain, clock=self.clock, tokens=registry_ or registry())
        self.api = TestClient(self.app, headers=ORGANIZER)
        created = self.api.post("/events", json={**EVENT, "capacity": tickets})
        assert created.status_code == 201, created.text
        self.event_id = created.json()["id"]
        assert self.api.post(f"/events/{self.event_id}/mint").status_code in (200, 201, 202)
        found = self.api.get("/tickets", params={"event_id": self.event_id}).json()
        self.ids = [t["id"] for t in found]
        self.holders = [Holder(i) for i in range(tickets)]
        for ticket_id, holder in zip(self.ids, self.holders, strict=True):
            response = self.api.post(
                f"/tickets/{ticket_id}/assign", json={"holder_pubkey": holder.pubkey}
            )
            assert response.status_code == 200, response.text
        self.clock.now = DOORS

    def ticket(self, index: int) -> dict:
        return self.api.get(f"/tickets/{self.ids[index]}").json()

    def response(
        self,
        index: int,
        *,
        gate: str = GATES[0],
        at: int | None = None,
        holder: Holder | None = None,
        outpoint: str | None = None,
        lifetime: int = 60,
        nonce: str | None = None,
        event_id: str | None = None,
    ) -> dict:
        """The wallet's signed answer to a challenge the gate made itself at ``at``."""
        at = self.clock.now if at is None else at
        holder = holder or self.holders[index]
        fields = {
            "v": 1,
            "type": "gate-response",
            "event_id": event_id or self.event_id,
            "gate_id": gate,
            "ticket_id": self.ids[index],
            "outpoint": outpoint or self.ticket(index)["outpoint"],
            "nonce": nonce or secrets.token_hex(32),
            "issued_at": at - 5,
            "expires_at": at - 5 + lifetime,
            "pubkey": holder.pubkey,
        }
        return {**fields, "sig": holder.sign(fields)}

    def sync(self, gate: str, entries: list[tuple[dict, int]], *, headers=None):
        body = {
            "event_id": self.event_id,
            "gate_id": gate,
            "entries": [{"response": r, "checked_in_at": at} for r, at in entries],
        }
        return self.api.post("/gate/sync", json=body, headers=headers or gate_headers(gate))

    def synced(self, gate: str, entries: list[tuple[dict, int]]) -> dict:
        response = self.sync(gate, entries)
        assert response.status_code == 200, response.text
        return response.json()
