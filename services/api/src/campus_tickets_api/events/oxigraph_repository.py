"""Events in Oxigraph (API-02): same interface as InMemoryEventRepository.

Each event is a ``schema:MusicEvent`` record in its own named graph, written
and read through ``campus_tickets_data.EventRepository`` (DATA-02). The store is
an embedded ``TicketStore`` or the stack's Oxigraph server (``SparqlHttpStore``).

Writes are read-modify-write under a process lock: one API process per store.
"""

from __future__ import annotations

import threading
from typing import Any

from campus_tickets_data import EventRepository

from campus_tickets_api.events.jsonld import event_to_jsonld, jsonld_to_event
from campus_tickets_api.events.repository import (
    EVENT_STATUSES,
    MAX_TRANSFERS,
    Event,
    EventNotEditableError,
    EventNotFoundError,
)
from campus_tickets_api.events.validation import parse_date_time, slugify

SERVER_FIELDS = ("id", "status", "max_transfers", "mint_txid")


class OxigraphEventRepository:
    def __init__(self, store: Any) -> None:
        self.store = store
        self.records = EventRepository(store)
        self._lock = threading.RLock()

    # --- Reading -------------------------------------------------------------

    def _load(self, event_id: str) -> Event:
        try:
            document = self.records.get(event_id)
        except ValueError:  # not a slug: such an event cannot exist
            document = None
        if document is None:
            raise EventNotFoundError(event_id)
        return jsonld_to_event(document)

    def get(self, event_id: str) -> Event:
        return self._load(event_id)

    def list(self) -> list[Event]:
        events = [self._load(event_id) for event_id in self.records.ids()]
        return sorted(events, key=lambda e: (parse_date_time(e["starts_at"]), e["id"]))

    # --- Writing -------------------------------------------------------------

    def _save(self, event: Event) -> Event:
        self.records.save(event_to_jsonld(event))
        return self._load(event["id"])

    def _unique_id(self, name: str) -> str:
        base = slugify(name)
        candidate, n = base, 2
        while self.records.exists(candidate):
            candidate = f"{base}-{n}"
            n += 1
        return candidate

    def create(self, data: dict[str, Any]) -> Event:
        with self._lock:
            event = {
                **data,
                "id": self._unique_id(data["name"]),
                "status": "draft",
                "max_transfers": MAX_TRANSFERS,
                "mint_txid": None,
            }
            return self._save(event)

    def _editable(self, event_id: str) -> Event:
        event = self._load(event_id)
        if event["status"] != "draft":
            raise EventNotEditableError(event_id, event["status"])
        return event

    def replace(self, event_id: str, data: dict[str, Any]) -> Event:
        """Replace the input fields; id, status and server fields are kept."""
        with self._lock:
            current = self._editable(event_id)
            return self._save({**data, **{k: current[k] for k in SERVER_FIELDS}})

    def delete(self, event_id: str) -> None:
        with self._lock:
            self._editable(event_id)
            self.records.delete(event_id)

    def set_status(self, event_id: str, status: str, mint_txid: str | None = None) -> Event:
        if status not in EVENT_STATUSES:
            raise ValueError(f"unknown status {status!r}")
        with self._lock:
            event = self._load(event_id)
            event["status"] = status
            if mint_txid is not None:
                event["mint_txid"] = mint_txid
            return self._save(event)

    def clear_mint_txid(self, event_id: str) -> None:
        with self._lock:
            event = self._load(event_id)
            event["mint_txid"] = None
            self._save(event)
