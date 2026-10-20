"""Oxigraph store for ticket records (DATA-01).

Each JSON-LD record lives in its own named graph, named after the record's
root ``id``. Writing a record replaces that graph atomically.
"""

from __future__ import annotations

from pathlib import Path

from pyoxigraph import Store


class TicketStore:
    """RDF store for JSON-LD ticket records; in memory unless ``path`` is given."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._store = Store(str(self.path)) if self.path is not None else Store()

    @property
    def oxigraph(self) -> Store:
        """The underlying pyoxigraph store, for SPARQL queries."""
        return self._store

    def flush(self) -> None:
        """Persist pending writes (no-op for in-memory stores)."""
        if self.path is not None:
            self._store.flush()
