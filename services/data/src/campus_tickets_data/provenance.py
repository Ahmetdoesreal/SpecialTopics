"""Ticket provenance in the store (DATA-04).

Every transaction is written to its own named graph, ``/tx/{txid}``, using the
MODEL-06 PROV-O mapping: a mint graph holds the mint activity, its tickets and
outputs; an assignment/transfer graph holds the move activity, the new output
and the spent output's ``prov:wasInvalidatedBy``. One transaction = one atomic
write, so a ticket's history is never half-recorded.

Writes are checked against what is already stored: a move must spend a known,
unspent output of the same ticket. Re-recording an identical transaction is a
no-op; recording different data under the same txid is refused.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from campus_tickets_model.iri import Outpoint, output_iri, ticket_iri, tx_iri
from campus_tickets_model.prov import PROV, mint_graph, move_graph, output_chain
from campus_tickets_model.rdf import CT, SCHEMA
from rdflib import RDF, Graph, Literal, URIRef
from rdflib.namespace import XSD

from campus_tickets_data.store import TicketStore

_PREFIXES = (
    "PREFIX prov: <http://www.w3.org/ns/prov#>\nPREFIX ct: <https://campus-tickets.example/ns#>\n"
)
_KINDS = {CT.Mint: "mint", CT.Assignment: "assignment", CT.Transfer: "transfer"}


class ProvenanceError(ValueError):
    """A provenance write contradicts what is already stored."""


class ConflictingTransactionError(ProvenanceError):
    pass


class UnknownOutputError(ProvenanceError):
    pass


class OutputAlreadySpentError(ProvenanceError):
    pass


class TicketMismatchError(ProvenanceError):
    pass


@dataclass(frozen=True)
class HistoryEntry:
    """One output in a ticket's life, with the transaction that created it."""

    outpoint: Outpoint
    kind: str  # "mint", "assignment" or "transfer"
    txid: str
    holder_pubkey: str | None
    at: datetime | None
    block_height: int | None
    price: Decimal | None
    spent: bool


def _comparable(graph: Graph) -> set[tuple]:
    """Triples compared by value: Oxigraph canonicalizes literals (250.00 -> 250)."""
    found = set()
    for s, p, o in graph:
        if isinstance(o, Literal):
            datatype = o.datatype or (None if o.language else XSD.string)
            o = ("literal", datatype, o.language, o.toPython())
        found.add((s, p, o))
    return found


class ProvenanceLog:
    """Writes and reads PROV-O transaction graphs in a TicketStore."""

    def __init__(self, store: TicketStore) -> None:
        self.store = store
        # Shared with every other writer of the store (DATA-03): two logs over one
        # store cannot both see an output unspent and both record a spend of it.
        self._lock = store.write_lock

    # --- Writing -------------------------------------------------------------

    def _tx_graph(self, txid: str) -> Graph | None:
        return self.store.get_graph(str(tx_iri(txid)))

    def _write(self, txid: str, graph: Graph) -> bool:
        """Store ``graph`` as the transaction's named graph. False if already identical."""
        iri = str(tx_iri(txid))
        existing = self._tx_graph(txid)
        if existing is not None:
            if _comparable(existing) == _comparable(graph):
                return False
            raise ConflictingTransactionError(f"transaction {txid} is already recorded differently")
        self.store.insert_graph(iri, graph)
        return True

    def record_mint(
        self,
        txid: str,
        vouts: Iterable[int],
        *,
        organizer: URIRef,
        event: URIRef,
        at: datetime | None = None,
        block_height: int | None = None,
    ) -> bool:
        """Record a mint transaction. Returns False if it was already recorded."""
        graph = mint_graph(
            txid, list(vouts), organizer=organizer, event=event, at=at, block_height=block_height
        )
        with self._lock:
            return self._write(txid, graph)

    def _check_spend(self, kind: str, txid: str, mint: Outpoint, spent: Outpoint) -> None:
        node = output_iri(spent)
        query = (
            _PREFIXES
            + "SELECT ?ticket ?gen ?kind ?spender WHERE {\n"
            + f"  GRAPH ?g {{ <{node}> prov:specializationOf ?ticket ; prov:wasGeneratedBy ?gen .\n"
            + "    ?gen a ?kind . FILTER(?kind IN (ct:Mint, ct:Assignment, ct:Transfer)) }\n"
            + f"  OPTIONAL {{ GRAPH ?h {{ <{node}> prov:wasInvalidatedBy ?spender }} }}\n}}"
        )
        rows = self.store.select(query)
        if not rows:
            raise UnknownOutputError(f"output {spent} is not a recorded ticket output")
        row = rows[0]
        if row["ticket"] != str(ticket_iri(mint)):
            raise TicketMismatchError(
                f"output {spent} belongs to {row['ticket']}, not {ticket_iri(mint)}"
            )
        spenders = {r["spender"] for r in rows if r["spender"] is not None}
        if spenders - {str(tx_iri(txid))}:
            raise OutputAlreadySpentError(f"output {spent} was already spent by {sorted(spenders)}")
        from_mint = row["kind"] == str(CT.Mint)
        if kind == "assignment" and not from_mint:
            raise ProvenanceError(f"an assignment must spend the mint output, {spent} is not one")
        if kind == "transfer" and from_mint:
            raise ProvenanceError(f"output {spent} is unassigned: assign it before transferring")

    def record_move(
        self,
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
    ) -> bool:
        """Record an assignment or transfer. Returns False if it was already recorded.

        Raises UnknownOutputError, TicketMismatchError, OutputAlreadySpentError or
        ProvenanceError when the move does not fit the stored history.
        """
        mint = (
            mint_outpoint if isinstance(mint_outpoint, Outpoint) else Outpoint.parse(mint_outpoint)
        )
        old = spent if isinstance(spent, Outpoint) else Outpoint.parse(spent)
        graph = move_graph(
            kind,
            txid,
            mint_outpoint=mint,
            spent=old,
            vout=vout,
            holder_pubkey=holder_pubkey,
            at=at,
            block_height=block_height,
            price=price,
        )
        with self._lock:
            self._check_spend(kind, txid, mint, old)
            return self._write(txid, graph)

    # --- Reading -------------------------------------------------------------

    def _ticket_graph(self, ticket: URIRef) -> Graph:
        """What ``history`` reads about the ticket's outputs, from every graph.

        Only the outputs' own triples, the facts about the activities that made
        them and the spends of them: not the whole mint graph, which holds up to
        300 tickets (DATA-03).

        Every branch starts from the ticket IRI, and the activity's predicates
        are a FILTER, not VALUES (DATA-11): Oxigraph joined the VALUES first and
        read every rdf:type triple of the store, so a gate check-in got slower
        with each event (37 ms on three 300-ticket events; now under 1 ms).
        """
        anchor = f"?out prov:specializationOf <{ticket}>"
        kept = f"<{RDF.type}>, prov:endedAtTime, ct:blockHeight, <{SCHEMA.price}>"
        spent = "GRAPH ?h { ?out prov:wasInvalidatedBy ?tx }"
        query = (
            _PREFIXES
            + "CONSTRUCT { ?out ?p ?o . ?act ?ap ?ao . ?out prov:wasInvalidatedBy ?tx }\nWHERE {\n"
            + f"  {{ GRAPH ?g {{ {anchor} ; ?p ?o }} }}\n"
            + f"  UNION {{ GRAPH ?g {{ {anchor} ; prov:wasGeneratedBy ?act . ?act ?ap ?ao }}\n"
            + f"    FILTER(?ap IN ({kept})) }}\n"
            + f"  UNION {{ GRAPH ?g {{ {anchor} }} {spent} }}\n}}"
        )
        return self.store.construct(query)

    def history(self, mint_outpoint: Outpoint | str) -> list[HistoryEntry]:
        """The ticket's outputs from mint to current (empty if the ticket is unknown)."""
        ticket = ticket_iri(mint_outpoint)
        graph = self._ticket_graph(ticket)
        entries = []
        for outpoint in output_chain(graph, ticket):
            node = output_iri(outpoint)
            activity = graph.value(node, PROV.wasGeneratedBy)
            kind = next((_KINDS[t] for t in graph.objects(activity, RDF.type) if t in _KINDS), None)
            holder = graph.value(node, CT.holderPubkey)
            at = graph.value(activity, PROV.endedAtTime)
            height = graph.value(activity, CT.blockHeight)
            price = graph.value(activity, SCHEMA.price)
            entries.append(
                HistoryEntry(
                    outpoint=outpoint,
                    kind=kind,
                    txid=outpoint.txid,
                    holder_pubkey=str(holder) if holder is not None else None,
                    at=at.toPython() if at is not None else None,
                    block_height=int(height) if height is not None else None,
                    price=Decimal(str(price)) if price is not None else None,
                    spent=graph.value(node, PROV.wasInvalidatedBy) is not None,
                )
            )
        return entries

    def held_at(self, mint_outpoint: Outpoint | str, at: datetime) -> HistoryEntry | None:
        """The ticket's output that was current at ``at`` (API-12: an offline gate entry is
        checked against the holder at that moment, not the one at sync time).

        An output whose move has no recorded time counts as current from the start. None
        if the ticket is unknown or had no holder yet at ``at``.
        """
        found = None
        for entry in self.history(mint_outpoint):
            if entry.at is None or entry.at <= at:
                found = entry
            else:
                break
        if found is None or found.kind == "mint" or found.holder_pubkey is None:
            return None
        return found

    def current(self, mint_outpoint: Outpoint | str) -> HistoryEntry | None:
        entries = self.history(mint_outpoint)
        return entries[-1] if entries else None

    def transfer_count(self, mint_outpoint: Outpoint | str) -> int:
        """Holder-to-holder transfers; the first assignment does not count."""
        return sum(1 for entry in self.history(mint_outpoint) if entry.kind == "transfer")

    def transactions(self) -> list[str]:
        """Recorded txids, sorted (other activities, such as check-ins, are not transactions)."""
        prefix = str(tx_iri("00" * 32))[:-64]
        return sorted(
            iri.removeprefix(prefix)
            for iri in self.store.records(str(PROV.Activity))
            if iri.startswith(prefix)
        )

    def has_transaction(self, txid: str) -> bool:
        return self.store.has_graph(str(tx_iri(txid)))
