"""Where the API keeps its RDF records (API-02).

``store_from_env`` picks the store from the environment:

- ``OXIGRAPH_URL``: an Oxigraph server (the compose stack), over the SPARQL 1.1
  protocol (``SparqlHttpStore``);
- ``OXIGRAPH_PATH``: an embedded on-disk store (``TicketStore(path)``);
- neither: an embedded in-memory store (tests, quick local runs).

For the server: ``OXIGRAPH_TIMEOUT_S`` (default 10) bounds each request and
``OXIGRAPH_ATTEMPTS`` (default 3) is how often a failing query is tried (API-06).
"""

from __future__ import annotations

import os
from collections.abc import Mapping

from campus_tickets_data import TicketStore

from campus_tickets_api.retry import RetryPolicy
from campus_tickets_api.storage.sparql_http import SparqlHttpStore, StoreUnavailableError

__all__ = ["SparqlHttpStore", "StoreUnavailableError", "store_from_env"]


def store_from_env(environ: Mapping[str, str] | None = None) -> TicketStore | SparqlHttpStore:
    env = os.environ if environ is None else environ
    if env.get("OXIGRAPH_URL"):
        return SparqlHttpStore(
            env["OXIGRAPH_URL"],
            timeout=float(env.get("OXIGRAPH_TIMEOUT_S", "10")),
            retry=RetryPolicy(attempts=int(env.get("OXIGRAPH_ATTEMPTS", "3"))),
        )
    if env.get("OXIGRAPH_PATH"):
        return TicketStore(env["OXIGRAPH_PATH"])
    return TicketStore()
