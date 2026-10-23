"""In-memory event repository (v1). API-02 swaps in the Oxigraph-backed store."""

from __future__ import annotations

import copy
import threading
from typing import Any

from campus_tickets_api.events.validation import parse_date_time, slugify

MAX_TRANSFERS = 3
EVENT_STATUSES = ("draft", "minting", "minted", "finished")

Event = dict[str, Any]


class EventNotFoundError(KeyError):
    pass


class EventNotEditableError(Exception):
    def __init__(self, event_id: str, status: str) -> None:
        super().__init__(f"event {event_id} is {status}; only draft events can change")
        self.event_id = event_id
        self.status = status


class InMemoryEventRepository:
    """Thread-safe dict of events; returns copies so callers never alias stored state."""

    def __init__(self) -> None:
        self._events: dict[str, Event] = {}
        self._lock = threading.Lock()

    def _unique_id(self, name: str) -> str:
        base = slugify(name)
        candidate, n = base, 2
        while candidate in self._events:
            candidate = f"{base}-{n}"
            n += 1
        return candidate

    def create(self, data: dict[str, Any]) -> Event:
        with self._lock:
            event = {
                **copy.deepcopy(data),
                "id": self._unique_id(data["name"]),
                "status": "draft",
                "max_transfers": MAX_TRANSFERS,
                "mint_txid": None,
            }
            self._events[event["id"]] = event
            return copy.deepcopy(event)

    def list(self) -> list[Event]:
        with self._lock:
            events = [copy.deepcopy(event) for event in self._events.values()]
        return sorted(events, key=lambda e: (parse_date_time(e["starts_at"]), e["id"]))

    def get(self, event_id: str) -> Event:
        with self._lock:
            if event_id not in self._events:
                raise EventNotFoundError(event_id)
            return copy.deepcopy(self._events[event_id])

    def _editable(self, event_id: str) -> Event:
        if event_id not in self._events:
            raise EventNotFoundError(event_id)
        event = self._events[event_id]
        if event["status"] != "draft":
            raise EventNotEditableError(event_id, event["status"])
        return event

    def replace(self, event_id: str, data: dict[str, Any]) -> Event:
        """Replace the input fields; id, status and server fields are kept."""
        with self._lock:
            current = self._editable(event_id)
            server = {k: current[k] for k in ("id", "status", "max_transfers", "mint_txid")}
            self._events[event_id] = {**copy.deepcopy(data), **server}
            return copy.deepcopy(self._events[event_id])

    def delete(self, event_id: str) -> None:
        with self._lock:
            self._editable(event_id)
            del self._events[event_id]

    def set_status(self, event_id: str, status: str, mint_txid: str | None = None) -> Event:
        """Lifecycle hook for later tasks (mint) and test seeding."""
        if status not in EVENT_STATUSES:
            raise ValueError(f"unknown status {status!r}")
        with self._lock:
            if event_id not in self._events:
                raise EventNotFoundError(event_id)
            event = self._events[event_id]
            event["status"] = status
            if mint_txid is not None:
                event["mint_txid"] = mint_txid
            return copy.deepcopy(event)

    def clear_mint_txid(self, event_id: str) -> None:
        """Forget a failed mint's txid so the draft can be minted again."""
        with self._lock:
            if event_id not in self._events:
                raise EventNotFoundError(event_id)
            self._events[event_id]["mint_txid"] = None
