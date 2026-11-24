"""Oxigraph store for ticket records (DATA-01).

Each JSON-LD record lives in its own named graph, named after the record's
root ``id``. Writing a record replaces that graph atomically. Conversion
between JSON-LD and RDF goes through the MODEL-02 helpers, so the shared
context is always resolved locally and parsing never touches the network.

Oxigraph keeps typed literals in canonical form: values survive a round trip
but their lexical form may change (``"250.00"^^xsd:decimal`` reads back as
``"250"``). Compare records by value, not by lexical form. Oxigraph also
returns ``xsd:string`` literals as simple literals (identical in RDF 1.1);
the datatype is restored on read for terms the shared context declares as
``xsd:string``, so records compact back to the same terms.

Every SPARQL call in this package goes through the methods below (``select``,
``ask``, ``construct``, ``update``, ``insert_graph``), never through pyoxigraph
directly (DATA-02). ``oxigraph`` stays available for callers that need the raw
store (dumps, the stack tests).
"""

from __future__ import annotations

import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from campus_tickets_model import (
    graph_to_jsonld,
    jsonld_to_graph,
    load_context,
    parse,
    serialize,
)
from pyoxigraph import NamedNode, QueryBoolean, QuerySolutions, RdfFormat, Store
from rdflib import Graph, Literal, URIRef
from rdflib.namespace import XSD

# Absolute http(s) IRI without characters that could break out of <...> in SPARQL.
_IRI = re.compile(r"https?://[^\s<>\"{}|\\^`]+", re.ASCII)


def _check_iri(iri: Any) -> str:
    if not isinstance(iri, str) or not _IRI.fullmatch(iri):
        raise ValueError(f"record id must be an absolute http(s) IRI, got {iri!r}")
    return iri


def _string_typed_predicates() -> set[URIRef]:
    context = load_context()["@context"]
    prefixes = {k: v for k, v in context.items() if isinstance(v, str) and v.endswith(("/", "#"))}
    predicates = set()
    for definition in context.values():
        if isinstance(definition, dict) and definition.get("@type") == "xsd:string":
            prefix, _, local = definition["@id"].partition(":")
            predicates.add(URIRef(prefixes[prefix] + local))
    return predicates


def _restore_string_datatypes(graph: Graph) -> Graph:
    predicates = _string_typed_predicates()
    for s, p, o in list(graph):
        if p in predicates and isinstance(o, Literal) and o.datatype is None and not o.language:
            graph.remove((s, p, o))
            graph.add((s, p, Literal(str(o), datatype=XSD.string)))
    return graph


def _record_update(document: dict[str, Any]) -> tuple[str, str]:
    """The checked IRI of a JSON-LD record and the update that replaces its graph."""
    iri = _check_iri(document.get("id") if isinstance(document, dict) else None)
    graph = jsonld_to_graph(document)
    if (URIRef(iri), None, None) not in graph:
        raise ValueError(f"record {iri} produced no triples about itself")
    triples = serialize(graph, "nt")
    return iri, f"DROP SILENT GRAPH <{iri}> ;\nINSERT DATA {{ GRAPH <{iri}> {{\n{triples}}} }}"


class Transaction:
    """Writes collected by ``TicketStore.transaction()``, sent as one update.

    Reads during the block see the store as it was before it: the writes are
    applied only when the block ends without an exception.
    """

    def __init__(self) -> None:
        self.operations: list[str] = []

    def update(self, update: str) -> None:
        if update.strip():
            self.operations.append(update)

    def put(self, document: dict[str, Any]) -> str:
        iri, update = _record_update(document)
        self.operations.append(update)
        return iri

    def drop(self, iri: str) -> None:
        self.operations.append(f"DROP SILENT GRAPH <{_check_iri(iri)}>")

    def insert_graph(self, iri: str, graph: Graph) -> None:
        triples = serialize(graph, "nt")
        self.operations.append(f"INSERT DATA {{ GRAPH <{_check_iri(iri)}> {{\n{triples}}} }}")


class TicketStore:
    """RDF store for JSON-LD ticket records; in memory unless ``path`` is given."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._store = Store(str(self.path)) if self.path is not None else Store()
        self.write_lock = threading.RLock()

    @property
    def oxigraph(self) -> Store:
        """The underlying pyoxigraph store, for SPARQL queries."""
        return self._store

    def flush(self) -> None:
        """Persist pending writes (no-op for in-memory stores)."""
        if self.path is not None:
            self._store.flush()

    # --- Writing -------------------------------------------------------------

    @contextmanager
    def transaction(self) -> Iterator[Transaction]:
        """Collect writes and apply them in one update when the block ends.

        Holds ``write_lock`` for the whole block, so checks made in it against
        the store still hold when the writes land. Nothing is written if the
        block raises or the combined update fails.
        """
        with self.write_lock:
            transaction = Transaction()
            yield transaction
            if transaction.operations:
                self._store.update(" ;\n".join(transaction.operations))

    def put(self, document: dict[str, Any]) -> str:
        """Store a JSON-LD record under its root ``id``, replacing any previous version."""
        iri, update = _record_update(document)
        # One update request: the old graph is dropped and the new one inserted atomically.
        with self.write_lock:
            self._store.update(update)
        return iri

    def put_many(self, documents: list[dict[str, Any]]) -> list[str]:
        """Store several records in one transaction: all of them or none."""
        with self.transaction() as transaction:
            return [transaction.put(document) for document in documents]

    def delete(self, iri: str) -> bool:
        """Remove a record; returns False if it was not stored."""
        node = NamedNode(_check_iri(iri))
        with self.write_lock:
            if not self._store.contains_named_graph(node):
                return False
            self._store.remove_graph(node)
        return True

    # --- Reading -------------------------------------------------------------

    def __contains__(self, iri: object) -> bool:
        try:
            return self._store.contains_named_graph(NamedNode(_check_iri(iri)))
        except ValueError:
            return False

    def __len__(self) -> int:
        return sum(1 for _ in self._store.named_graphs())

    def get_graph(self, iri: str) -> Graph | None:
        """The record as an rdflib graph, or None if it is not stored."""
        node = NamedNode(_check_iri(iri))
        if not self._store.contains_named_graph(node):
            return None
        data = self._store.dump(format=RdfFormat.N_TRIPLES, from_graph=node)
        return _restore_string_datatypes(parse(data.decode("utf-8"), "nt"))

    def get(self, iri: str) -> dict[str, Any] | None:
        """The record as compacted JSON-LD (shared context URL), or None."""
        graph = self.get_graph(iri)
        return graph_to_jsonld(graph) if graph is not None else None

    def records(self, rdf_type: str | None = None) -> list[str]:
        """Sorted record IRIs, optionally only those whose root has ``rdf_type``."""
        if rdf_type is None:
            return sorted(graph.value for graph in self._store.named_graphs())
        type_iri = _check_iri(rdf_type)
        solutions = self._store.query(
            f"SELECT DISTINCT ?g WHERE {{ GRAPH ?g {{ ?g a <{type_iri}> }} }}"
        )
        return sorted(solution["g"].value for solution in solutions)

    def __iter__(self) -> Iterator[str]:
        return iter(self.records())

    # --- SPARQL --------------------------------------------------------------

    def select(self, query: str) -> list[dict[str, str | None]]:
        """Run a SELECT; each row maps variable names to plain string values.

        Unbound variables are None. IRIs and literals both come back as their
        string value (literals in Oxigraph's canonical lexical form).
        """
        solutions = self._store.query(query)
        if not isinstance(solutions, QuerySolutions):
            raise ValueError("select() needs a SELECT query")
        names = [variable.value for variable in solutions.variables]
        rows = []
        for solution in solutions:
            row: dict[str, str | None] = {}
            for name in names:
                term = solution[name]
                row[name] = None if term is None else term.value
            rows.append(row)
        return rows

    def ask(self, query: str) -> bool:
        result = self._store.query(query)
        if not isinstance(result, QueryBoolean):
            raise ValueError("ask() needs an ASK query")
        return bool(result)

    def construct(self, query: str, graph: Graph | None = None) -> Graph:
        """Run a CONSTRUCT and parse its triples into ``graph`` (or a new rdflib graph)."""
        data = self._store.query(query).serialize(format=RdfFormat.N_TRIPLES)
        return parse(data.decode("utf-8"), "nt", graph=graph)

    def update(self, update: str) -> None:
        """Run a SPARQL update; one call is one transaction."""
        with self.write_lock:
            self._store.update(update)

    def has_graph(self, iri: str) -> bool:
        return self._store.contains_named_graph(NamedNode(_check_iri(iri)))

    def insert_graph(self, iri: str, graph: Graph) -> None:
        """Add ``graph``'s triples to the named graph ``iri`` in one transaction."""
        transaction = Transaction()
        transaction.insert_graph(iri, graph)
        self.update(transaction.operations[0])
