"""Finishing work that failed halfway (API-06).

An assignment or transfer is a chain move followed by local writes. Either
half can fail on its own, and the two cases need opposite handling:

* **The chain half's outcome is unknown** (the node took the signed move but
  never answered). Building a second move would spend the same ticket output a
  second way. ``PendingAssignments`` keeps the signed move per ticket; the
  next assignment request for that ticket sends the *same* transaction again
  (``ChainClient.resume_move``) and only then writes the ticket. A request for
  another holder is refused (409 ``assignment_pending``) while one is pending.
* **The chain move happened but the history write failed** (Oxigraph down).
  The ticket is already moved, so failing the request would make the caller
  repeat a move that is done. The PROV-O write goes to ``HistoryBacklog``
  instead and is written before the next move is, or by ``flush``.
  ``record_move`` is idempotent, so a write that did land is not doubled.

Both live in memory next to the in-memory ticket repository they complete.
"""

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from typing import Any

from campus_tickets_data.provenance import ProvenanceError

from campus_tickets_api.chain import PendingMove
from campus_tickets_api.storage import StoreUnavailableError

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PendingAssignment:
    move: PendingMove
    holder_pubkey: str
    lock_height: int


class PendingAssignments:
    def __init__(self) -> None:
        self._items: dict[str, PendingAssignment] = {}
        self._lock = threading.Lock()

    def get(self, ticket_id: str) -> PendingAssignment | None:
        with self._lock:
            return self._items.get(ticket_id)

    def put(self, ticket_id: str, pending: PendingAssignment) -> None:
        with self._lock:
            self._items[ticket_id] = pending

    def pop(self, ticket_id: str) -> None:
        with self._lock:
            self._items.pop(ticket_id, None)

    def __len__(self) -> int:
        with self._lock:
            return len(self._items)


class HistoryBacklog:
    """PROV-O move writes that waited for the store, oldest first."""

    def __init__(self, provenance: Any) -> None:
        self.provenance = provenance
        self._moves: list[tuple[str, str, dict[str, Any]]] = []
        self._lock = threading.Lock()

    def __len__(self) -> int:
        with self._lock:
            return len(self._moves)

    def record_move(self, kind: str, txid: str, **fields: Any) -> None:
        """Write the move after any older waiting ones; keep it if the store is down."""
        with self._lock:
            self._moves.append((kind, txid, fields))
            self._flush_locked()

    def flush(self) -> int:
        """Write what waits; returns how many moves still wait."""
        with self._lock:
            self._flush_locked()
            return len(self._moves)

    def _flush_locked(self) -> None:
        while self._moves:
            kind, txid, fields = self._moves[0]
            try:
                self.provenance.record_move(kind, txid, **fields)
            except StoreUnavailableError as exc:
                log.warning("history write of %s waits for the store: %s", txid, exc)
                return
            except ProvenanceError as exc:
                # The chain move already happened; a history that cannot take it
                # (e.g. a ticket seeded without its mint) is logged, not retried.
                log.warning("history of %s not updated: %s", fields.get("mint_outpoint"), exc)
            self._moves.pop(0)
