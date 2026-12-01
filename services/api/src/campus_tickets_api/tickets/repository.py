"""In-memory ticket state (v1).

Holds what the gate and the rules need: the ticket's current outpoint and holder,
its status and first check-in time. API-04 fills it from minting/assignment;
tests and the gate demo seed it directly. API-02/DATA-02 move it to Oxigraph.
"""

from __future__ import annotations

import copy
import threading
from datetime import UTC, datetime
from typing import Any

TICKET_STATUSES = ("unassigned", "assigned", "used", "void")
MAX_TRANSFERS = 3

Ticket = dict[str, Any]


class TicketNotFoundError(KeyError):
    pass


class InMemoryTicketRepository:
    def __init__(self) -> None:
        self._tickets: dict[str, Ticket] = {}
        self._lock = threading.Lock()

    def add(
        self,
        *,
        ticket_id: str,
        event_id: str,
        outpoint: str | None = None,
        holder_pubkey: str | None = None,
        status: str | None = None,
        transfer_count: int = 0,
        lock_height: int | None = None,
    ) -> Ticket:
        """Store a ticket (contracts Ticket shape). ``ticket_id`` is the mint outpoint."""
        status = status or ("assigned" if holder_pubkey else "unassigned")
        if status not in TICKET_STATUSES:
            raise ValueError(f"unknown status {status!r}")
        ticket = {
            "id": ticket_id,
            "event_id": event_id,
            "outpoint": outpoint or ticket_id,
            "status": status,
            "holder_pubkey": holder_pubkey,
            "transfer_count": transfer_count,
            "checked_in_at": None,
        }
        if lock_height is not None:
            ticket["lock_height"] = lock_height
        with self._lock:
            if ticket_id in self._tickets:
                raise ValueError(f"ticket {ticket_id} already exists")
            self._tickets[ticket_id] = ticket
            return copy.deepcopy(ticket)

    def get(self, ticket_id: str) -> Ticket:
        with self._lock:
            if ticket_id not in self._tickets:
                raise TicketNotFoundError(ticket_id)
            return copy.deepcopy(self._tickets[ticket_id])

    def find(self, ticket_id: str) -> Ticket | None:
        try:
            return self.get(ticket_id)
        except TicketNotFoundError:
            return None

    def list(
        self, *, event_id: str | None = None, holder_pubkey: str | None = None
    ) -> list[Ticket]:
        with self._lock:
            tickets = [copy.deepcopy(t) for t in self._tickets.values()]
        if event_id is not None:
            tickets = [t for t in tickets if t["event_id"] == event_id]
        if holder_pubkey is not None:
            tickets = [t for t in tickets if t["holder_pubkey"] == holder_pubkey]
        return sorted(tickets, key=lambda t: (t["event_id"], t["id"]))

    def check_in(self, ticket_id: str, at: datetime) -> tuple[bool, str | None]:
        """Atomically mark the ticket used. Returns (newly_checked_in, first_checkin_at)."""
        with self._lock:
            ticket = self._tickets[ticket_id]
            if ticket["checked_in_at"] is not None:
                return False, ticket["checked_in_at"]
            ticket["checked_in_at"] = at.isoformat().replace("+00:00", "Z")
            ticket["status"] = "used"
            return True, ticket["checked_in_at"]

    def check_in_earliest(self, ticket_id: str, at: datetime) -> tuple[bool, str]:
        """Keep the earliest check-in time (API-12, offline entries arrive late).

        Returns (this call set the time, the ticket's first check-in time).
        """
        stamp = at.astimezone(UTC).isoformat().replace("+00:00", "Z")
        with self._lock:
            ticket = self._tickets[ticket_id]
            current = ticket["checked_in_at"]
            if current is not None and _instant(current) <= at:
                return False, current
            ticket["checked_in_at"] = stamp
            ticket["status"] = "used"
            return True, stamp

    def update(self, ticket_id: str, **fields: Any) -> Ticket:
        with self._lock:
            if ticket_id not in self._tickets:
                raise TicketNotFoundError(ticket_id)
            if "status" in fields and fields["status"] not in TICKET_STATUSES:
                raise ValueError(f"unknown status {fields['status']!r}")
            self._tickets[ticket_id].update(fields)
            return copy.deepcopy(self._tickets[ticket_id])


def _instant(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))
