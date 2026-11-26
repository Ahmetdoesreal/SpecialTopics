"""A record store on an Oxigraph server, over the SPARQL 1.1 protocol (API-02).

It offers the part of ``campus_tickets_data.TicketStore`` that the data
repositories use (``put``, ``get``, ``get_graph``, ``delete``, ``in``,
``select``, ``ask``, ``construct``, ``update``), so ``EventRepository`` works
the same on an embedded store and on the stack's Oxigraph container:

- queries: ``POST {url}/query`` (``application/sparql-query``), results as
  ``application/sparql-results+json`` or N-Triples for CONSTRUCT;
- updates: ``POST {url}/update`` (``application/sparql-update``).

Writing a record drops and re-inserts its named graph in one update request,
which Oxigraph applies as one transaction, as the embedded store does.
``transaction()`` and ``write_lock`` behave as on ``TicketStore`` (DATA-03):
the collected writes go to the server as one update request. The lock only
orders the writers of this process; the API runs one process per store.

Retries (API-06): every request has ``timeout`` seconds. A query that fails
in a passing way (unreachable, timed out, 502/503/504) is repeated under the
``retry`` policy: queries do not change anything. An update is repeated only
when the connection was refused, so the server never saw it; an update that
timed out may have been applied and is reported, not repeated.
"""

from __future__ import annotations

import json
import re
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from campus_tickets_data import Transaction
from campus_tickets_model import graph_to_jsonld, jsonld_to_graph, parse, serialize
from rdflib import Graph, URIRef

from campus_tickets_api.retry import RetryPolicy

_IRI = re.compile(r"https?://[^\s<>\"{}|\\^`]+", re.ASCII)


TRANSIENT_STATUS = frozenset({502, 503, 504})


class StoreUnavailableError(RuntimeError):
    """The Oxigraph server could not be reached or refused the request.

    ``transient``: trying again later may work (unreachable, timeout, 502/503/504).
    ``sent``: the server may have received the request; False only when the
    connection was refused, so an update that failed this way was not applied.
    """

    def __init__(self, message: str, *, transient: bool = True, sent: bool = True) -> None:
        super().__init__(message)
        self.transient = transient
        self.sent = sent


def _refused(exc: BaseException) -> bool:
    reason = getattr(exc, "reason", exc)
    return isinstance(reason, ConnectionRefusedError)


def _retry_read(exc: Exception) -> bool:
    return isinstance(exc, StoreUnavailableError) and exc.transient


def _retry_write(exc: Exception) -> bool:
    return isinstance(exc, StoreUnavailableError) and exc.transient and not exc.sent


def _check_iri(iri: Any) -> str:
    if not isinstance(iri, str) or not _IRI.fullmatch(iri):
        raise ValueError(f"record id must be an absolute http(s) IRI, got {iri!r}")
    return iri


class SparqlHttpStore:
    def __init__(
        self,
        url: str,
        *,
        timeout: float = 10,
        opener: Callable[..., Any] = urllib.request.urlopen,
        retry: RetryPolicy | None = None,
    ) -> None:
        if not url.startswith(("http://", "https://")):
            raise ValueError(f"OXIGRAPH_URL must be an http(s) URL, got {url!r}")
        self.url = url.rstrip("/")
        self.timeout = timeout
        self._open = opener
        self.retry = retry if retry is not None else RetryPolicy()
        self.write_lock = threading.RLock()

    def _post(self, path: str, body: str, content_type: str, accept: str | None = None) -> bytes:
        retry_on = _retry_write if path == "/update" else _retry_read
        return self.retry.call(
            lambda: self._post_once(path, body, content_type, accept), retry_on=retry_on
        )

    def _post_once(
        self, path: str, body: str, content_type: str, accept: str | None = None
    ) -> bytes:
        headers = {"Content-Type": f"{content_type}; charset=utf-8"}
        if accept:
            headers["Accept"] = accept
        request = urllib.request.Request(
            f"{self.url}{path}", data=body.encode("utf-8"), headers=headers, method="POST"
        )
        try:
            with self._open(request, timeout=self.timeout) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:200]
            raise StoreUnavailableError(
                f"Oxigraph answered {exc.code}: {detail}", transient=exc.code in TRANSIENT_STATUS
            ) from None
        except (urllib.error.URLError, OSError) as exc:
            raise StoreUnavailableError(
                f"Oxigraph is unreachable at {self.url}: {exc}", sent=not _refused(exc)
            ) from None

    # --- SPARQL --------------------------------------------------------------

    def select(self, query: str) -> list[dict[str, str | None]]:
        raw = self._post(
            "/query", query, "application/sparql-query", "application/sparql-results+json"
        )
        results = json.loads(raw)
        if "results" not in results:
            raise ValueError("select() needs a SELECT query")
        names = results["head"]["vars"]
        return [
            {name: (row[name]["value"] if name in row else None) for name in names}
            for row in results["results"]["bindings"]
        ]

    def ask(self, query: str) -> bool:
        raw = self._post(
            "/query", query, "application/sparql-query", "application/sparql-results+json"
        )
        results = json.loads(raw)
        if "boolean" not in results:
            raise ValueError("ask() needs an ASK query")
        return bool(results["boolean"])

    def construct(self, query: str, graph: Graph | None = None) -> Graph:
        raw = self._post("/query", query, "application/sparql-query", "application/n-triples")
        return parse(raw.decode("utf-8"), "nt", graph=graph)

    def update(self, update: str) -> None:
        with self.write_lock:
            self._post("/update", update, "application/sparql-update")

    @contextmanager
    def transaction(self) -> Iterator[Transaction]:
        """Collect writes; send them as one update when the block ends without error."""
        with self.write_lock:
            transaction = Transaction()
            yield transaction
            if transaction.operations:
                self.update(" ;\n".join(transaction.operations))

    # --- Records -------------------------------------------------------------

    def __contains__(self, iri: object) -> bool:
        try:
            name = _check_iri(iri)
        except ValueError:
            return False
        return self.ask(f"ASK {{ GRAPH <{name}> {{ ?s ?p ?o }} }}")

    def has_graph(self, iri: str) -> bool:
        return _check_iri(iri) in self

    def put(self, document: dict[str, Any]) -> str:
        iri = _check_iri(document.get("id") if isinstance(document, dict) else None)
        graph = jsonld_to_graph(document)
        if (URIRef(iri), None, None) not in graph:
            raise ValueError(f"record {iri} produced no triples about itself")
        triples = serialize(graph, "nt")
        self.update(f"DROP SILENT GRAPH <{iri}> ;\nINSERT DATA {{ GRAPH <{iri}> {{\n{triples}}} }}")
        return iri

    def insert_graph(self, iri: str, graph: Graph) -> None:
        triples = serialize(graph, "nt")
        self.update(f"INSERT DATA {{ GRAPH <{_check_iri(iri)}> {{\n{triples}}} }}")

    def get_graph(self, iri: str) -> Graph | None:
        name = _check_iri(iri)
        if name not in self:
            return None
        return self.construct(f"CONSTRUCT {{ ?s ?p ?o }} WHERE {{ GRAPH <{name}> {{ ?s ?p ?o }} }}")

    def get(self, iri: str) -> dict[str, Any] | None:
        graph = self.get_graph(iri)
        return graph_to_jsonld(graph) if graph is not None else None

    def delete(self, iri: str) -> bool:
        name = _check_iri(iri)
        if name not in self:
            return False
        self.update(f"DROP GRAPH <{name}>")
        return True
