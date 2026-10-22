"""PROV-O mapping of a ticket's on-chain life (MODEL-06).

    ticket  (prov:Entity, schema:Ticket)        /ticket/{mint txid}:{vout}  stable
      ^ prov:specializationOf
    output  (prov:Entity, ct:TicketOutput)      /output/{txid}:{vout}       one per UTXO
      | prov:wasGeneratedBy / prov:wasDerivedFrom (previous output)
    tx      (prov:Activity, ct:Mint | ct:Assignment | ct:Transfer)   /tx/{txid}
            prov:used (spent output), prov:generated (new outputs)
    key     (prov:Agent)                        /key/{pubkey}      output prov:wasAttributedTo

A spent output is ``prov:wasInvalidatedBy`` the transaction that spent it, so the
current output is the one that is not invalidated. DATA-04 writes these graphs
to the store; this module only builds them.
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from rdflib import RDF, Graph, Literal, Namespace, URIRef
from rdflib.namespace import XSD

from campus_tickets_model.iri import (
    Outpoint,
    key_iri,
    output_iri,
    ticket_iri,
    tx_iri,
)
from campus_tickets_model.rdf import CT, SCHEMA, new_graph

PROV = Namespace("http://www.w3.org/ns/prov#")
MOVE_KINDS = {"assignment": CT.Assignment, "transfer": CT.Transfer}


def _graph(graph: Graph | None) -> Graph:
    target = graph if graph is not None else new_graph()
    target.bind("prov", PROV)
    return target


def _when(graph: Graph, activity: URIRef, at: datetime | None, block_height: int | None) -> None:
    if at is not None:
        if at.tzinfo is None:
            raise ValueError("activity time must be timezone-aware")
        stamp = Literal(at.isoformat(), datatype=XSD.dateTime)
        graph.add((activity, PROV.startedAtTime, stamp))
        graph.add((activity, PROV.endedAtTime, stamp))
    if block_height is not None:
        if isinstance(block_height, bool) or not isinstance(block_height, int) or block_height < 0:
            raise ValueError(f"block_height must be a non-negative integer, got {block_height!r}")
        graph.add((activity, CT.blockHeight, Literal(block_height, datatype=XSD.integer)))


def _activity(graph: Graph, txid: str, kind: URIRef) -> URIRef:
    activity = tx_iri(txid)
    graph.add((activity, RDF.type, PROV.Activity))
    graph.add((activity, RDF.type, kind))
    graph.add((activity, CT.txid, Literal(Outpoint(txid, 0).txid)))
    return activity


def _output(graph: Graph, outpoint: Outpoint, ticket: URIRef, activity: URIRef) -> URIRef:
    node = output_iri(outpoint)
    graph.add((node, RDF.type, PROV.Entity))
    graph.add((node, RDF.type, CT.TicketOutput))
    graph.add((node, CT.outpoint, Literal(str(outpoint))))
    graph.add((node, PROV.specializationOf, ticket))
    graph.add((node, PROV.wasGeneratedBy, activity))
    graph.add((activity, PROV.generated, node))
    return node


def mint_graph(
    txid: str,
    vouts: list[int] | range,
    *,
    organizer: URIRef,
    event: URIRef,
    at: datetime | None = None,
    block_height: int | None = None,
    graph: Graph | None = None,
) -> Graph:
    """One mint transaction creating a ticket at each of ``vouts``."""
    vouts = list(vouts)
    if not vouts or len(set(vouts)) != len(vouts):
        raise ValueError("vouts must be non-empty and unique")
    target = _graph(graph)
    activity = _activity(target, txid, CT.Mint)
    target.add((activity, PROV.wasAssociatedWith, organizer))
    target.add((organizer, RDF.type, PROV.Agent))
    _when(target, activity, at, block_height)
    for vout in vouts:
        mint = Outpoint(txid, vout)
        ticket = ticket_iri(mint)
        target.add((ticket, RDF.type, PROV.Entity))
        target.add((ticket, RDF.type, SCHEMA.Ticket))
        target.add((ticket, CT.mintOutpoint, Literal(str(mint))))
        target.add((ticket, CT.forEvent, event))
        target.add((ticket, PROV.wasAttributedTo, organizer))
        _output(target, mint, ticket, activity)
    return target


def move_graph(
    kind: str,
    txid: str,
    *,
    mint_outpoint: Outpoint | str,
    spent: Outpoint | str,
    vout: int,
    holder_pubkey: str,
    at: datetime | None = None,
    block_height: int | None = None,
    price: Decimal | str | None = None,
    graph: Graph | None = None,
) -> Graph:
    """An assignment (club -> first holder) or transfer (holder -> holder).

    ``spent`` is the output the ticket leaves; ``txid:vout`` is where it lands.
    ``price`` (decimal, main currency unit) is the agreed resale price, if any.
    """
    if kind not in MOVE_KINDS:
        raise ValueError(f"kind must be one of {sorted(MOVE_KINDS)}, got {kind!r}")
    mint = mint_outpoint if isinstance(mint_outpoint, Outpoint) else Outpoint.parse(mint_outpoint)
    old = spent if isinstance(spent, Outpoint) else Outpoint.parse(spent)
    new = Outpoint(txid, vout)
    if old.txid == new.txid:
        raise ValueError("a transaction cannot spend its own output")
    target = _graph(graph)
    ticket = ticket_iri(mint)
    activity = _activity(target, txid, MOVE_KINDS[kind])
    _when(target, activity, at, block_height)
    previous = output_iri(old)
    target.add((activity, PROV.used, previous))
    target.add((previous, PROV.wasInvalidatedBy, activity))
    node = _output(target, new, ticket, activity)
    target.add((node, PROV.wasDerivedFrom, previous))
    holder = key_iri(holder_pubkey)
    target.add((holder, RDF.type, PROV.Agent))
    target.add((node, PROV.wasAttributedTo, holder))
    target.add((node, CT.holderPubkey, Literal(holder_pubkey)))
    target.add((activity, PROV.wasAssociatedWith, holder))
    if price is not None:
        amount = Decimal(str(price))
        if not amount.is_finite() or amount < 0:
            raise ValueError(f"price must be a non-negative decimal, got {price!r}")
        target.add((activity, SCHEMA.price, Literal(amount, datatype=XSD.decimal)))
    return target


def output_chain(graph: Graph, ticket: URIRef | str) -> list[Outpoint]:
    """The ticket's outputs from mint to current, following prov:wasDerivedFrom."""
    ticket = URIRef(str(ticket))
    outputs = set(graph.subjects(PROV.specializationOf, ticket))
    children: dict[URIRef, URIRef] = {}
    roots = []
    for node in outputs:
        parent = graph.value(node, PROV.wasDerivedFrom)
        if parent is None:
            roots.append(node)
        elif parent in children:
            raise ValueError(f"ticket {ticket} forks at {parent}")
        else:
            children[parent] = node
    if not outputs:
        return []
    if len(roots) != 1:
        raise ValueError(f"ticket {ticket} has {len(roots)} root outputs, expected 1")
    chain, node = [], roots[0]
    while node is not None:
        chain.append(Outpoint.parse(str(graph.value(node, CT.outpoint))))
        node = children.get(node)
    if len(chain) != len(outputs):
        raise ValueError(f"ticket {ticket} has outputs outside its chain")
    return chain


def current_output(graph: Graph, ticket: URIRef | str) -> Outpoint | None:
    """Latest output of the ticket (None if it has none)."""
    chain = output_chain(graph, ticket)
    return chain[-1] if chain else None


def transfer_count(graph: Graph, ticket: URIRef | str) -> int:
    """Holder-to-holder transfers (the first assignment does not count)."""
    count = 0
    for outpoint in output_chain(graph, ticket)[1:]:
        activity = graph.value(output_iri(outpoint), PROV.wasGeneratedBy)
        if (activity, RDF.type, CT.Transfer) in graph:
            count += 1
    return count
