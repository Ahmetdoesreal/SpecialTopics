"""In-memory transfer requests. API-08 completes them with the signed PSBT.

A request is ``pending`` until the holder's signed PSBT arrives, then
``completed`` (broadcast), or ``flagged`` (unusual history, waiting for an
organizer) and then ``completed`` or ``rejected``. ``pending`` and ``flagged``
are open: a ticket has at most one open request.
"""

from __future__ import annotations

import copy
import threading
import uuid
from collections.abc import Callable
from typing import Any

TransferRequest = dict[str, Any]
TRANSFER_STATUSES = ("pending", "flagged", "completed", "rejected", "cancelled")
OPEN_STATUSES = ("pending", "flagged")


class TransferPendingError(Exception):
    def __init__(self, ticket_id: str, request_id: str) -> None:
        super().__init__(f"ticket {ticket_id} already has a pending transfer request {request_id}")
        self.request_id = request_id


class StatusChangedError(Exception):
    def __init__(self, request_id: str, status: str) -> None:
        super().__init__(f"transfer request {request_id} is {status}")
        self.status = status


class InMemoryTransferRepository:
    def __init__(self, new_id: Callable[[], str] = lambda: str(uuid.uuid4())) -> None:
        self._requests: dict[str, TransferRequest] = {}
        self._new_id = new_id
        self._lock = threading.Lock()

    def create(self, **fields: Any) -> TransferRequest:
        """Store a pending request; refuses a second pending one for the same ticket."""
        with self._lock:
            for existing in self._requests.values():
                if (
                    existing["ticket_id"] == fields["ticket_id"]
                    and existing["status"] in OPEN_STATUSES
                ):
                    raise TransferPendingError(fields["ticket_id"], existing["id"])
            request = {"id": self._new_id(), **fields, "status": "pending"}
            self._requests[request["id"]] = request
            return copy.deepcopy(request)

    def get(self, request_id: str) -> TransferRequest | None:
        with self._lock:
            found = self._requests.get(request_id)
            return copy.deepcopy(found) if found else None

    def for_ticket(self, ticket_id: str) -> list[TransferRequest]:
        with self._lock:
            found = [
                copy.deepcopy(r) for r in self._requests.values() if r["ticket_id"] == ticket_id
            ]
        return sorted(found, key=lambda r: r["created_at"])

    def list(self, *, status: str | None = None) -> list[TransferRequest]:
        with self._lock:
            found = [
                copy.deepcopy(r)
                for r in self._requests.values()
                if status is None or r["status"] == status
            ]
        return sorted(found, key=lambda r: (r["created_at"], r["id"]))

    def set_status(self, request_id: str, status: str) -> TransferRequest:
        return self.update(request_id, status=status)

    def update(
        self, request_id: str, *, expect: str | None = None, **fields: Any
    ) -> TransferRequest:
        """Change fields; with ``expect`` only if the status still is that one
        (else StatusChangedError), so two organizers cannot both decide."""
        if "status" in fields and fields["status"] not in TRANSFER_STATUSES:
            raise ValueError(f"unknown status {fields['status']!r}")
        with self._lock:
            current = self._requests[request_id]
            if expect is not None and current["status"] != expect:
                raise StatusChangedError(request_id, current["status"])
            current.update(fields)
            return copy.deepcopy(current)
