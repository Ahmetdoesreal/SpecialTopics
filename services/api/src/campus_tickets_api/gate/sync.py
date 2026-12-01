"""Offline check-ins sent late: ``POST /gate/sync`` (API-12).

A gate that lost the API keeps admitting people with the downloaded ticket list
(GATE-08) and its own challenges. Back online, it sends each entry: the wallet's
signed response and the moment the gate let the holder in. The server checks
every entry again, as the gate did, but against the ticket's holder *at that
moment* (the ticket may have moved since), then records it with the rule
"first entry wins": for each ticket the earliest entry in time is the check-in,
whatever order gates sync in, and every later one is a ``duplicate``, a conflict
for the organizer (the same ticket shown twice).

Sending a batch again is safe. The ledger remembers each (gate, nonce) synced
or verified online, so a repeat is ``already_synced`` and a nonce used for
another ticket is ``nonce_reused``. One bad entry never fails the batch.
"""

from __future__ import annotations

import threading
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from campus_tickets_data import CheckInError

from campus_tickets_api.gate.message import (
    MAX_CHALLENGE_LIFETIME_S,
    VERSION,
    is_valid_outpoint,
    is_well_formed_response,
    verify_signature,
)

MAX_SYNC_ENTRIES = 500
# A gate's clock may run a little ahead of the server's; more than this is refused.
MAX_CLOCK_AHEAD_S = 300
RESULTS = ("accepted", "duplicate", "already_synced", "rejected")


@dataclass(frozen=True)
class LedgerEntry:
    ticket_id: str
    checked_in_at: int


class SyncLedger:
    """Which (gate, nonce) pairs were already turned into a check-in, and for which ticket."""

    def __init__(self) -> None:
        self._entries: dict[tuple[str, str], LedgerEntry] = {}
        self._lock = threading.Lock()

    def claim(self, gate_id: str, nonce: str, ticket_id: str, at: int) -> LedgerEntry | None:
        """Record the pair unless it is known; returns the earlier entry if it was."""
        with self._lock:
            known = self._entries.get((gate_id, nonce))
            if known is None:
                self._entries[(gate_id, nonce)] = LedgerEntry(ticket_id, at)
            return known

    def peek(self, gate_id: str, nonce: str) -> LedgerEntry | None:
        with self._lock:
            return self._entries.get((gate_id, nonce))

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)


def _iso(at: datetime) -> str:
    return at.astimezone(UTC).isoformat().replace("+00:00", "Z")


class GateSync:
    """Checks and records one batch; ``state`` is the app state (tickets, checkins, ...)."""

    def __init__(self, state: Any, *, event_id: str, gate_id: str, now: int) -> None:
        self.state = state
        self.event_id = event_id
        self.gate_id = gate_id
        self.now = now

    def run(self, entries: list[dict[str, Any]]) -> dict[str, Any]:
        # Earliest first, so within one batch the first entry wins without replacing.
        order = sorted(range(len(entries)), key=lambda i: (entries[i]["checked_in_at"], i))
        results: list[dict[str, Any] | None] = [None] * len(entries)
        for index in order:
            results[index] = {"index": index, **self._entry(entries[index])}
        summary = Counter(r["result"] for r in results)
        return {
            "event_id": self.event_id,
            "gate_id": self.gate_id,
            "results": results,
            "summary": {name: summary.get(name, 0) for name in RESULTS},
        }

    # --- one entry ------------------------------------------------------------------------

    def _entry(self, entry: dict[str, Any]) -> dict[str, Any]:
        response = entry["response"]
        at = entry["checked_in_at"]
        ticket_id = response.get("ticket_id")
        ticket_id = ticket_id if is_valid_outpoint(ticket_id) else None

        def rejected(reason: str) -> dict[str, Any]:
            return {"ticket_id": ticket_id, "result": "rejected", "reason": reason}

        if response.get("v") != VERSION or isinstance(response.get("v"), bool):
            return rejected("unsupported_version")
        if not is_well_formed_response(response):
            return rejected("malformed")
        if response["event_id"] != self.event_id:
            return rejected("wrong_event")
        if response["gate_id"] != self.gate_id:
            return rejected("wrong_gate")
        issued, expires = response["issued_at"], response["expires_at"]
        if not (issued <= at <= expires and expires - issued <= MAX_CHALLENGE_LIFETIME_S):
            return rejected("challenge_expired")
        if at > self.now + MAX_CLOCK_AHEAD_S:
            return rejected("future_entry")
        known = self.state.sync_ledger.peek(self.gate_id, response["nonce"])
        if known is not None:
            if known.ticket_id != ticket_id:
                return rejected("nonce_reused")
            return {"ticket_id": ticket_id, "result": "already_synced", **self._first(ticket_id)}
        when = datetime.fromtimestamp(at, UTC)
        problem = self._holder_problem(response, when)
        if problem:
            return rejected(problem)
        if not verify_signature(response["pubkey"], response["sig"], response):
            return rejected("bad_signature")
        # Claim the nonce only now: a failed entry can be fixed and sent again.
        known = self.state.sync_ledger.claim(self.gate_id, response["nonce"], ticket_id, at)
        if known is not None:  # a racing request synced it a moment ago
            if known.ticket_id != ticket_id:
                return rejected("nonce_reused")
            return {"ticket_id": ticket_id, "result": "already_synced", **self._first(ticket_id)}
        return {"ticket_id": ticket_id, **self._record(ticket_id, response, when)}

    def _holder_problem(self, response: dict[str, Any], when: datetime) -> str | None:
        """The ticket existed, was not void, and the presented key held it at ``when``."""
        ticket = self.state.tickets.find(response["ticket_id"])
        if ticket is None or ticket["event_id"] != self.event_id:
            return "not_holder"
        if ticket["status"] == "void":
            return "ticket_void"
        held = self.state.provenance.held_at(response["ticket_id"], when)
        if held is not None:
            shown = (str(held.outpoint), held.holder_pubkey)
        elif self.state.provenance.current(response["ticket_id"]) is None:
            shown = (ticket["outpoint"], ticket["holder_pubkey"])  # no history: seeded ticket
        else:
            return "not_holder"  # not sold yet at that moment
        if shown != (response["outpoint"], response["pubkey"]):
            return "not_holder"
        return None

    def _record(self, ticket_id: str, response: dict[str, Any], when: datetime) -> dict[str, Any]:
        try:
            stored = self.state.checkins.record_earliest(
                ticket_id, gate_id=self.gate_id, at=when, output=response["outpoint"]
            )
        except CheckInError:
            stored = None
        if stored is None:  # a ticket without store history (seeded): the API's own view
            first, first_at = self.state.tickets.check_in_earliest(ticket_id, when)
            result = {"result": "accepted" if first else "duplicate", "first_checkin_at": first_at}
            return result
        first_at = _iso(stored.check_in.at)
        self.state.tickets.check_in_earliest(ticket_id, stored.check_in.at)
        result = {
            "result": "accepted" if stored.accepted else "duplicate",
            "first_checkin_at": first_at,
            "first_gate_id": stored.check_in.gate_id,
        }
        if stored.superseded is not None:
            result["superseded"] = {
                "gate_id": stored.superseded.gate_id,
                "checked_in_at": _iso(stored.superseded.at),
            }
        return result

    def _first(self, ticket_id: str) -> dict[str, Any]:
        """The ticket's current first check-in, for an entry synced before."""
        try:
            found = self.state.checkins.get(ticket_id)
        except CheckInError:
            found = None
        if found is not None:
            return {"first_checkin_at": _iso(found.at), "first_gate_id": found.gate_id}
        ticket = self.state.tickets.find(ticket_id)
        if ticket and ticket.get("checked_in_at"):
            return {"first_checkin_at": ticket["checked_in_at"]}
        return {}
