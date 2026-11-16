"""Lost ticket: void the old ticket and reissue a replacement (API-05).

The chain side (CHAIN-14) mints one fresh P2WPKH(club) output; the old output
stays on chain, locked to the lost key. What makes the old ticket void is the
record written here, through services/data's store:

- the replacement's mint graph (``/tx/{replacement_txid}``, DATA-04), so the new
  ticket has a history from its first output;
- a void graph ``/void/{mint outpoint}``: a ``ct:Void`` PROV activity by the
  organizer that used (invalidated) the old ticket's current output, and
  ``ct:ticketStatus "void"`` / ``ct:replacedBy`` on the old ticket.
"""

from __future__ import annotations

from datetime import datetime

from campus_tickets_model.iri import Outpoint, event_iri, output_iri, ticket_iri
from campus_tickets_model.jsonld import BASE_IRI
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, new_graph
from rdflib import RDF, Graph, Literal, URIRef
from rdflib.namespace import XSD

from campus_tickets_api.chain import Reissued
from campus_tickets_api.events.jsonld import ORGANIZER_IRI


def void_iri(mint_outpoint: str) -> URIRef:
    return URIRef(f"{BASE_IRI}void/{Outpoint.parse(mint_outpoint)}")


def void_graph(old: dict, reissued: Reissued, at: datetime) -> Graph:
    graph = new_graph()
    graph.bind("prov", PROV)
    activity = void_iri(old["id"])
    old_ticket = ticket_iri(old["id"])
    new_ticket = ticket_iri(reissued.replacement_outpoint)
    stamp = Literal(at.isoformat(), datatype=XSD.dateTime)
    graph.add((activity, RDF.type, PROV.Activity))
    graph.add((activity, RDF.type, CT.Void))
    graph.add((activity, CT.ticket, old_ticket))
    graph.add((activity, CT.forEvent, event_iri(old["event_id"])))
    graph.add((activity, PROV.used, output_iri(old["outpoint"])))
    graph.add((activity, PROV.wasAssociatedWith, URIRef(ORGANIZER_IRI)))
    graph.add((activity, PROV.endedAtTime, stamp))
    graph.add((output_iri(old["outpoint"]), PROV.invalidatedAtTime, stamp))
    graph.add((old_ticket, CT.ticketStatus, Literal("void", datatype=XSD.string)))
    graph.add((old_ticket, CT.replacedBy, new_ticket))
    graph.add((new_ticket, PROV.wasRevisionOf, old_ticket))
    return graph


def record(store, provenance, old: dict, reissued: Reissued, at: datetime) -> None:
    """Write the replacement's mint and the void record (each graph is one atomic write)."""
    provenance.record_mint(
        reissued.replacement_txid,
        [reissued.replacement_vout],
        organizer=URIRef(ORGANIZER_IRI),
        event=event_iri(old["event_id"]),
        at=at,
    )
    store.insert_graph(str(void_iri(old["id"])), void_graph(old, reissued, at))
