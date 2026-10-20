"""RDFLib helpers: JSON-LD records <-> RDF graphs (MODEL-02).

Records reference the shared context by URL (``CONTEXT_URL``). That URL is not
hosted: it is always resolved to the packaged context, and any other remote
context is rejected, so parsing never touches the network.
"""

from __future__ import annotations

import copy
import json
from typing import Any

from rdflib import Graph, Namespace
from rdflib.namespace import XSD

from campus_tickets_model.jsonld import CONTEXT_URL, load_context

SCHEMA = Namespace("https://schema.org/")
CT = Namespace("https://campus-tickets.example/ns#")

JsonLd = dict[str, Any] | list[Any]


class RemoteContextError(ValueError):
    """A record used a context that cannot be resolved offline."""


def new_graph() -> Graph:
    """Empty graph with only the project prefixes bound (schema, ct, xsd)."""
    graph = Graph(bind_namespaces="none")
    graph.bind("schema", SCHEMA)
    graph.bind("ct", CT)
    graph.bind("xsd", XSD)
    return graph


def _resolve_context(value: Any) -> Any:
    if value == CONTEXT_URL:
        return load_context()["@context"]
    if isinstance(value, list | tuple):
        return [_resolve_context(item) for item in value]
    if isinstance(value, dict):
        if "@import" in value:
            raise RemoteContextError("JSON-LD context imports are not supported offline")
        return _inline_contexts(value)
    if value is None:
        return None
    raise RemoteContextError(f"only {CONTEXT_URL} may be referenced, got {value!r}")


def _inline_contexts(value: Any) -> Any:
    """Replace every @context reference (at any depth) with the local document."""
    if isinstance(value, list | tuple):
        return [_inline_contexts(item) for item in value]
    if isinstance(value, dict):
        return {
            key: _resolve_context(item) if key == "@context" else _inline_contexts(item)
            for key, item in value.items()
        }
    return value


def jsonld_to_graph(document: JsonLd, graph: Graph | None = None) -> Graph:
    """Parse a JSON-LD record (or list of records) into ``graph`` (new if omitted)."""
    target = graph if graph is not None else new_graph()
    inlined = _inline_contexts(copy.deepcopy(document))
    target.parse(data=json.dumps(inlined), format="json-ld")
    return target
