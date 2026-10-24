"""In-memory transfer requests (v1). API-08 completes them with the signed PSBT."""

from __future__ import annotations

import copy
import threading
import uuid
from collections.abc import Callable
from typing import Any

TransferRequest = dict[str, Any]


class TransferPendingError(Exception):
    def __init__(self, ticket_id: str, request_id: str) -> None:
        super().__init__(f"ticket {ticket_id} already has a pending transfer request {request_id}")
        self.request_id = request_id


class InMemoryTransferRepository:
    def __init__(self, new_id: Callable[[], str] = lambda: str(uuid.uuid4())) -> None:
        self._requests: dict[str, TransferRequest] = {}
        self._new_id = new_id
        self._lock = threading.Lock()

    def create(self, **fields: Any) -> TransferRequest:
        """Store a pending request; refuses a second pending one for the same ticket."""
        with self._lock:
            for existing in self._requests.values():
                if existing["ticket_id"] == fields["ticket_id"] and existing["status"] == "pending":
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

    def set_status(self, request_id: str, status: str) -> TransferRequest:
        if status not in ("pending", "completed", "rejected", "cancelled"):
            raise ValueError(f"unknown status {status!r}")
        with self._lock:
            self._requests[request_id]["status"] = status
            return copy.deepcopy(self._requests[request_id])
