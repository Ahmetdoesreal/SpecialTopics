"""Content-negotiated RDF documents for tickets and transactions (API-05).

``GET /tickets/{id}`` answers JSON (the contract's Ticket, with its transfer
history) by default and the ticket's RDF document for ``application/ld+json``,
``text/turtle`` or ``application/n-triples``. The IRIs themselves dereference
too: ``GET /ticket/{txid}:{vout}`` and ``GET /tx/{txid}`` serve the RDF documents
MODEL-07 cuts out of the store (JSON-LD unless the client asks otherwise).
Anything else is 406 with the offered types in ``detail``.
"""

from __future__ import annotations

from typing import Any

from campus_tickets_model.documents import (
    JSON_LD,
    N_TRIPLES,
    TURTLE,
    NotAcceptable,
    document_for,
    is_empty,
    negotiate,
    render,
)
from campus_tickets_model.iri import Outpoint, event_iri, ticket_iri, tx_iri
from campus_tickets_model.jsonld import CONTEXT_URL
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, jsonld_to_graph, new_graph
from fastapi import Request, Response
from rdflib import Graph, Literal

from campus_tickets_api.events.jsonld import ORGANIZER_IRI
from campus_tickets_api.problems import ProblemError, not_found

JSON = "application/json"
RDF_TYPES = (JSON_LD, TURTLE, N_TRIPLES)
TICKET_TYPES = (JSON, *RDF_TYPES)  # plain JSON first: browsers and the apps get the Ticket


def rdf_content(description: str) -> dict[str, Any]:
    """OpenAPI ``responses`` entry for a 200 with the RDF media types."""
    return {
        "description": description,
        "content": {media_type: {"schema": {"type": "string"}} for media_type in RDF_TYPES},
    }


def not_acceptable(offered: tuple[str, ...]) -> ProblemError:
    return ProblemError(
        406,
        "not_acceptable",
        "Not acceptable",
        detail="Available: " + ", ".join(offered),
    )


def choose(request: Request, offered: tuple[str, ...]) -> str:
    try:
        return negotiate(request.headers.get("accept"), offered)
    except NotAcceptable:
        raise not_acceptable(offered) from None


def rdf_response(graph: Graph, media_type: str) -> Response:
    representation = render(graph, media_type)
    return Response(
        content=representation.body.encode("utf-8"),
        media_type=representation.content_type,
        headers={"Vary": "Accept"},
    )


def _graphs_mentioning(store: Any, iris: list[str], graph: Graph | None = None) -> Graph:
    """Union of the store's named graphs in which one of ``iris`` appears."""
    target = graph if graph is not None else new_graph()
    if not iris:
        return target
    values = " ".join(f"<{iri}>" for iri in sorted(set(iris)))
    query = (
        "CONSTRUCT { ?s ?p ?o } WHERE {\n"
        f"  {{ SELECT DISTINCT ?g WHERE {{ VALUES ?n {{ {values} }}\n"
        "      GRAPH ?g { { ?n ?x ?y } UNION { ?y ?x ?n } } } }\n"
        "  GRAPH ?g { ?s ?p ?o }\n}"
    )
    return store.construct(query, graph=target)


def ticket_state_graph(ticket: dict[str, Any]) -> Graph:
    """The ticket's current state (the API's record) as schema:Ticket triples."""
    record: dict[str, Any] = {
        "@context": CONTEXT_URL,
        "id": str(ticket_iri(ticket["id"])),
        "type": "Ticket",
        "forEvent": str(event_iri(ticket["event_id"])),
        "issuedBy": ORGANIZER_IRI,
        "ticketNumber": str(Outpoint.parse(ticket["id"]).vout),
        "mintOutpoint": ticket["id"],
        "outpoint": ticket["outpoint"],
        "ticketStatus": ticket["status"],
        "transferCount": ticket["transfer_count"],
    }
    if ticket.get("holder_pubkey"):
        record["holderPubkey"] = ticket["holder_pubkey"]
    if ticket.get("lock_height") is not None:
        record["lockHeight"] = ticket["lock_height"]
    graph = jsonld_to_graph(record)
    graph.bind("prov", PROV)
    node = ticket_iri(ticket["id"])
    if ticket.get("replaced_by"):
        graph.add((node, CT.replacedBy, ticket_iri(ticket["replaced_by"])))
    if ticket.get("replaces"):
        graph.add((node, PROV.wasRevisionOf, ticket_iri(ticket["replaces"])))
    return graph


def _drop_duplicate_literals(graph: Graph) -> Graph:
    """The same value written as "x" and "x"^^xsd:string (the mint graph and the
    JSON-LD state) is one value: keep the typed form."""
    seen: dict[tuple, Literal] = {}
    for s, p, o in list(graph):
        if not isinstance(o, Literal):
            continue
        key = (s, p, str(o))
        other = seen.get(key)
        if other is None:
            seen[key] = o
        elif other != o:
            plain = other if other.datatype is None else o
            graph.remove((s, p, plain))
            seen[key] = other if plain is o else o
    return graph


def ticket_document(store: Any, ticket: dict[str, Any]) -> Graph:
    iri = str(ticket_iri(ticket["id"]))
    source = _graphs_mentioning(store, [iri], ticket_state_graph(ticket))
    return _drop_duplicate_literals(document_for(source, iri))


def tx_document(store: Any, txid: str) -> Graph:
    iri = str(tx_iri(txid))
    source = _graphs_mentioning(store, [iri])
    outputs = [
        str(node)
        for predicate in (PROV.used, PROV.generated)
        for node in source.objects(tx_iri(txid), predicate)
    ]
    _graphs_mentioning(store, outputs, source)
    return document_for(source, iri)


def require(document: Graph, what: str) -> Graph:
    if is_empty(document):
        raise not_found(f"No {what}")
    return document
