"""Gate check-ins in the store (DATA-07).

A check-in is a PROV-O activity in its own named graph, named after the ticket:
``/checkin/{mint txid}:{vout}``. Because the graph name depends only on the
ticket, a ticket can have at most one check-in, and the store enforces it: the
write is a single SPARQL update that inserts only if that graph is still empty,
so of two gates racing for the same ticket exactly one wins. The loser gets the
winner's record back (time and gate) to show "already used".

    checkin (prov:Activity, ct:CheckIn)   /checkin/{ticket}
      prov:used            the ticket's current output (/output/...)
      ct:ticket            /ticket/{mint outpoint}
      ct:forEvent          the ticket's event
      prov:wasAssociatedWith /key/{holder}  (the holder who signed at the gate)
      prov:endedAtTime, ct:gateId
"""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass
from datetime import datetime

from campus_tickets_model.iri import Outpoint, key_iri, output_iri, ticket_iri
from campus_tickets_model.jsonld import BASE_IRI
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, new_graph, serialize
from rdflib import RDF, Literal, URIRef
from rdflib.namespace import XSD

from campus_tickets_data.provenance import ProvenanceError, ProvenanceLog
from campus_tickets_data.store import TicketStore

_GATE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PREFIXES = (
    "PREFIX prov: <http://www.w3.org/ns/prov#>\nPREFIX ct: <https://campus-tickets.example/ns#>\n"
)


class CheckInError(ProvenanceError):
    """The ticket cannot be checked in (unknown, or not yet assigned to a holder)."""


class UnknownTicketError(CheckInError):
    pass


class TicketNotAssignedError(CheckInError):
    pass


def _outpoint(value: Outpoint | str) -> Outpoint:
    return value if isinstance(value, Outpoint) else Outpoint.parse(value)


def checkin_iri(mint_outpoint: Outpoint | str) -> URIRef:
    """The one check-in a ticket can have."""
    return URIRef(f"{BASE_IRI}checkin/{_outpoint(mint_outpoint)}")


@dataclass(frozen=True)
class CheckIn:
    ticket: Outpoint
    output: Outpoint
    holder_pubkey: str
    gate_id: str
    at: datetime
    event: str | None


@dataclass(frozen=True)
class CheckInResult:
    """``accepted`` is True only for the call that wrote the check-in.

    ``superseded`` (``record_earliest`` only): the later check-in this one replaced.
    """

    accepted: bool
    check_in: CheckIn
    superseded: CheckIn | None = None


class CheckInLog:
    """Writes and reads check-ins; ticket state comes from the DATA-04 provenance."""

    def __init__(self, store: TicketStore, provenance: ProvenanceLog | None = None) -> None:
        self.store = store
        self.provenance = provenance or ProvenanceLog(store)

    def _event_of(self, ticket: URIRef) -> URIRef | None:
        rows = self.store.select(
            _PREFIXES + f"SELECT ?e WHERE {{ GRAPH ?g {{ <{ticket}> ct:forEvent ?e }} }} LIMIT 1"
        )
        return URIRef(rows[0]["e"]) if rows else None

    def record(self, mint_outpoint: Outpoint | str, *, gate_id: str, at: datetime) -> CheckInResult:
        """Check the ticket in, unless it already is.

        Raises UnknownTicketError / TicketNotAssignedError, or ValueError for a
        bad gate id or naive time.
        """
        mint = _outpoint(mint_outpoint)
        if not isinstance(gate_id, str) or not _GATE_ID.fullmatch(gate_id):
            raise ValueError(f"gate_id must be a slug, got {gate_id!r}")
        if not isinstance(at, datetime) or at.tzinfo is None:
            raise ValueError("check-in time must be a timezone-aware datetime")
        with self.store.write_lock:  # the holder checked here is the one written (DATA-03)
            return self._record(mint, gate_id, at)

    def record_earliest(
        self,
        mint_outpoint: Outpoint | str,
        *,
        gate_id: str,
        at: datetime,
        output: Outpoint | str | None = None,
    ) -> CheckInResult:
        """Check the ticket in unless it already has an *earlier* check-in (API-12).

        Offline gates send their entries late and in any order; the first entry in
        time wins. An entry earlier than the stored one replaces it (``accepted`` and
        ``superseded``); a later or equal one is refused with the stored entry.
        ``output``: the ticket output shown at the gate (default: the one current at
        ``at``). Same errors as ``record``.
        """
        mint = _outpoint(mint_outpoint)
        if not isinstance(gate_id, str) or not _GATE_ID.fullmatch(gate_id):
            raise ValueError(f"gate_id must be a slug, got {gate_id!r}")
        if not isinstance(at, datetime) or at.tzinfo is None:
            raise ValueError("check-in time must be a timezone-aware datetime")
        with self.store.write_lock:
            existing = self.get(mint)
            if existing is None:
                return self._record(mint, gate_id, at, output=output, as_of=True)
            if existing.at <= at:
                return CheckInResult(accepted=False, check_in=existing)
            result = self._record(mint, gate_id, at, output=output, as_of=True, replace=True)
            return CheckInResult(
                accepted=result.accepted, check_in=result.check_in, superseded=existing
            )

    def _shown(self, mint: Outpoint, at: datetime, output: Outpoint | str | None):
        if self.provenance.current(mint) is None:
            raise UnknownTicketError(f"ticket {mint} is not recorded")
        if output is None:
            return self.provenance.held_at(mint, at)
        wanted = _outpoint(output)
        return next((e for e in self.provenance.history(mint) if e.outpoint == wanted), None)

    def _record(
        self,
        mint: Outpoint,
        gate_id: str,
        at: datetime,
        *,
        output: Outpoint | str | None = None,
        as_of: bool = False,
        replace: bool = False,
    ) -> CheckInResult:
        if not as_of:  # online: the ticket's current output
            current = self.provenance.current(mint)
            if current is None:
                raise UnknownTicketError(f"ticket {mint} is not recorded")
        else:
            current = self._shown(mint, at, output)
        if current is None or current.kind == "mint" or current.holder_pubkey is None:
            raise TicketNotAssignedError(f"ticket {mint} has no holder yet")

        ticket = ticket_iri(mint)
        activity = checkin_iri(mint)
        token = secrets.token_hex(16)
        graph = new_graph()
        graph.add((activity, RDF.type, PROV.Activity))
        graph.add((activity, RDF.type, CT.CheckIn))
        graph.add((activity, PROV.used, output_iri(current.outpoint)))
        graph.add((activity, CT.ticket, ticket))
        event = self._event_of(ticket)
        if event is not None:
            graph.add((activity, CT.forEvent, event))
        graph.add((activity, PROV.wasAssociatedWith, key_iri(current.holder_pubkey)))
        graph.add((activity, CT.holderPubkey, Literal(current.holder_pubkey)))
        graph.add((activity, CT.gateId, Literal(gate_id)))
        graph.add((activity, PROV.endedAtTime, Literal(at.isoformat(), datatype=XSD.dateTime)))
        graph.add((activity, CT.attempt, Literal(token)))
        triples = serialize(graph, "nt")
        # One update = one transaction: insert only into a still-empty check-in graph,
        # or (record_earliest) drop the later entry and insert this one together.
        drop = f"DROP SILENT GRAPH <{activity}> ;\n" if replace else ""
        self.store.update(
            _PREFIXES
            + drop
            + f"INSERT {{ GRAPH <{activity}> {{\n{triples}}} }}\n"
            + f"WHERE {{ FILTER NOT EXISTS {{ GRAPH <{activity}> {{ ?s ?p ?o }} }} }}"
        )
        stored, attempt = self._read(mint)
        return CheckInResult(accepted=attempt == token, check_in=stored)

    def _read(self, mint: Outpoint) -> tuple[CheckIn | None, str | None]:
        graph = self.store.get_graph(str(checkin_iri(mint)))
        if graph is None:
            return None, None
        activity = checkin_iri(mint)
        output = graph.value(activity, PROV.used)
        event = graph.value(activity, CT.forEvent)
        check_in = CheckIn(
            ticket=mint,
            output=Outpoint.parse(str(output).rsplit("/", 1)[-1]),
            holder_pubkey=str(graph.value(activity, CT.holderPubkey)),
            gate_id=str(graph.value(activity, CT.gateId)),
            at=graph.value(activity, PROV.endedAtTime).toPython(),
            event=str(event) if event is not None else None,
        )
        attempt = graph.value(activity, CT.attempt)
        return check_in, str(attempt) if attempt is not None else None

    def get(self, mint_outpoint: Outpoint | str) -> CheckIn | None:
        """The ticket's check-in, or None if it has not been used."""
        return self._read(_outpoint(mint_outpoint))[0]

    def is_checked_in(self, mint_outpoint: Outpoint | str) -> bool:
        return str(checkin_iri(mint_outpoint)) in self.store

    # --- Queries -----------------------------------------------------------------

    def _tickets(self, event: URIRef | None) -> list[Outpoint]:
        where = f"; ct:forEvent <{event}> " if event is not None else ""
        rows = self.store.select(
            _PREFIXES
            + f"SELECT ?t WHERE {{ GRAPH ?g {{ ?g a ct:CheckIn ; ct:ticket ?t {where}}} }}"
        )
        return [Outpoint.parse(row["t"].rsplit("/", 1)[-1]) for row in rows]

    def check_ins(self, event: URIRef | str | None = None) -> list[CheckIn]:
        """Check-ins (all, or for one event IRI) in entry order."""
        event_node = URIRef(str(event)) if event is not None else None
        found = [self.get(ticket) for ticket in self._tickets(event_node)]
        return sorted(found, key=lambda c: (c.at, str(c.ticket)))

    def count(self, event: URIRef | str | None = None) -> int:
        """Number of tickets used (all, or for one event IRI)."""
        event_node = URIRef(str(event)) if event is not None else None
        return len(self._tickets(event_node))
