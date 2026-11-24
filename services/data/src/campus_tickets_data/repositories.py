"""Repositories over the ticket store (DATA-02).

Callers ask questions in domain terms; the SPARQL lives here.

- ``EventRepository``: ``schema:MusicEvent`` JSON-LD records, one named graph
  per event (``/event/{id}``), listed with one SELECT.
- ``TicketRepository``: a ticket's current state (current output, holder,
  transfers, check-in) derived from the DATA-04 provenance and DATA-07
  check-in graphs in a single query.
- ``TicketOutputRepository``: the on-chain outputs that carry tickets: which
  are unspent (what the chain watcher follows), which ticket an output belongs
  to and which transaction spent it.

Every value put into a query is checked first (event slugs, outpoints and
public keys have fixed shapes), so no caller input reaches SPARQL unchecked.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from campus_tickets_model.iri import (
    Outpoint,
    event_iri,
    mint_outpoint_of,
    output_iri,
    parse_iri,
    ticket_iri,
)
from rdflib.namespace import XSD
from rdflib.term import Literal

from campus_tickets_data.store import TicketStore

PREFIXES = """\
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX ct: <https://campus-tickets.example/ns#>
PREFIX schema: <https://schema.org/>
"""
_PUBKEY = re.compile(r"^0[23][0-9a-f]{64}$")
_SCHEMA = "https://schema.org/"
_CT = "https://campus-tickets.example/ns#"
_KINDS = {f"{_CT}Mint": "mint", f"{_CT}Assignment": "assignment", f"{_CT}Transfer": "transfer"}


def _outpoint(value: Outpoint | str) -> Outpoint:
    return value if isinstance(value, Outpoint) else Outpoint.parse(value)


def _event_node(event: str) -> str:
    """An event slug or event IRI, as a checked IRI."""
    text = str(event)
    if text.startswith(("http://", "https://")):
        kind, _ = parse_iri(text)
        if kind != "event":
            raise ValueError(f"not an event IRI: {text!r}")
        return text
    return str(event_iri(text))


def _datetime(value: str | None) -> datetime | None:
    return None if value is None else Literal(value, datatype=XSD.dateTime).toPython()


def _embed(document: dict[str, Any], root: str) -> dict[str, Any]:
    """Turn a flat ``@graph`` into the root node with the other nodes nested once."""
    if "@graph" not in document:
        return document
    nodes = {node["id"]: node for node in document["@graph"] if "id" in node}
    used: set[str] = {root}

    def nest(value: Any) -> Any:
        if isinstance(value, list):
            return [nest(item) for item in value]
        if isinstance(value, str) and value in nodes and value not in used:
            used.add(value)
            return {key: nest(item) for key, item in nodes[value].items()}
        return value

    body = {key: nest(value) for key, value in nodes[root].items()}
    return {"@context": document["@context"], **body}


# --- Events --------------------------------------------------------------------


class EventRecordError(ValueError):
    """The document is not an event record this repository can store."""


@dataclass(frozen=True)
class EventSummary:
    iri: str
    event_id: str
    name: str | None
    starts_at: datetime | None
    ends_at: datetime | None
    capacity: int | None
    status: str | None  # schema:eventStatus local name, e.g. "EventScheduled"


EVENTS_QUERY = (
    PREFIXES
    + """\
SELECT ?event ?name ?start ?end ?capacity ?status WHERE {
  GRAPH ?event {
    ?event a schema:MusicEvent .
    OPTIONAL { ?event schema:name ?name }
    OPTIONAL { ?event schema:startDate ?start }
    OPTIONAL { ?event schema:endDate ?end }
    OPTIONAL { ?event schema:maximumAttendeeCapacity ?capacity }
    OPTIONAL { ?event schema:eventStatus ?status }
  }
}
ORDER BY ?start ?event
"""
)


class EventRepository:
    """Event records (JSON-LD ``MusicEvent``), each in its own named graph."""

    def __init__(self, store: TicketStore) -> None:
        self.store = store

    def save(self, document: dict[str, Any]) -> str:
        """Store or replace an event; its ``id`` must be ``/event/{slug}``."""
        if not isinstance(document, dict):
            raise EventRecordError("an event record must be a JSON-LD object")
        types = document.get("type", [])
        if "MusicEvent" not in (types if isinstance(types, list) else [types]):
            raise EventRecordError("an event record must have type MusicEvent")
        try:
            kind, _ = parse_iri(document.get("id", ""))
        except ValueError as exc:
            raise EventRecordError(str(exc)) from None
        if kind != "event":
            raise EventRecordError(f"event id must be an event IRI, got {document.get('id')!r}")
        return self.store.put(document)

    def get(self, event: str) -> dict[str, Any] | None:
        """The event as compacted JSON-LD (slug or IRI), or None.

        The store returns a record with nested nodes (offer, place, organizer)
        as a flat ``@graph``; they are embedded back under the event here.
        """
        iri = _event_node(event)
        document = self.store.get(iri)
        return _embed(document, iri) if document is not None else None

    def exists(self, event: str) -> bool:
        return _event_node(event) in self.store

    def delete(self, event: str) -> bool:
        return self.store.delete(_event_node(event))

    def list(self) -> list[EventSummary]:
        """Every event, ordered by start time, then IRI."""
        rows = self.store.select(EVENTS_QUERY)
        return [
            EventSummary(
                iri=row["event"],
                event_id=parse_iri(row["event"])[1],
                name=row["name"],
                starts_at=_datetime(row["start"]),
                ends_at=_datetime(row["end"]),
                capacity=int(row["capacity"]) if row["capacity"] is not None else None,
                status=row["status"].removeprefix(_SCHEMA) if row["status"] else None,
            )
            for row in rows
        ]

    def ids(self) -> list[str]:
        return [summary.event_id for summary in self.list()]


# --- Tickets -------------------------------------------------------------------


@dataclass(frozen=True)
class TicketRecord:
    """A ticket's state now, derived from its transaction and check-in graphs."""

    iri: str
    mint_outpoint: Outpoint
    event: str
    outpoint: Outpoint  # current output
    holder_pubkey: str | None
    transfer_count: int
    checked_in_at: datetime | None

    @property
    def status(self) -> str:
        """``unassigned``, ``assigned`` or ``used`` (``void`` arrives with CHAIN-14)."""
        if self.checked_in_at is not None:
            return "used"
        return "assigned" if self.holder_pubkey is not None else "unassigned"


# A ticket's state comes from four small queries joined here, not one query
# that joins every graph with every other (DATA-03): that one took seconds for
# a 300-ticket event, these take milliseconds. Each one is restricted to the
# tickets asked about with VALUES.
TICKET_ROOTS = (
    PREFIXES
    + """\
SELECT ?ticket ?mint ?event WHERE {
  %(values)s
  GRAPH ?g { ?ticket a schema:Ticket ; ct:mintOutpoint ?mint ; ct:forEvent ?event . }
}
"""
)
CURRENT_OUTPUTS = (
    PREFIXES
    + """\
SELECT ?ticket ?outpoint ?holder WHERE {
  %(values)s
  GRAPH ?g { ?out prov:specializationOf ?ticket ; ct:outpoint ?outpoint . }
  FILTER NOT EXISTS { GRAPH ?s { ?out prov:wasInvalidatedBy ?spender } }
  # After the filter, not inside the first GRAPH: there Oxigraph evaluates the
  # OPTIONAL for every output in the store before VALUES narrows it.
  OPTIONAL { GRAPH ?g { ?out ct:holderPubkey ?holder } }
}
"""
)
TRANSFER_COUNTS = (
    PREFIXES
    + """\
SELECT ?ticket (COUNT(DISTINCT ?moved) AS ?transfers) WHERE {
  %(values)s
  GRAPH ?g {
    ?moved prov:specializationOf ?ticket ; prov:wasGeneratedBy ?move .
    ?move a ct:Transfer .
  }
}
GROUP BY ?ticket
"""
)
CHECK_INS = (
    PREFIXES
    + """\
SELECT ?ticket ?checkin WHERE {
  %(values)s
  GRAPH ?g { ?use a ct:CheckIn ; ct:ticket ?ticket ; prov:endedAtTime ?checkin }
}
"""
)
HELD_BY = (
    PREFIXES
    + """\
SELECT DISTINCT ?ticket WHERE {
  GRAPH ?g { ?out ct:holderPubkey "%(holder)s" ; prov:specializationOf ?ticket . }
  FILTER NOT EXISTS { GRAPH ?s { ?out prov:wasInvalidatedBy ?spender } }
}
"""
)


def _values(variable: str, iris) -> str:
    """A VALUES block over already checked IRIs ("" for no restriction)."""
    if iris is None:
        return ""
    return f"VALUES ?{variable} {{ {' '.join(f'<{iri}>' for iri in iris)} }}"


def _holder(holder: str) -> str:
    if not isinstance(holder, str) or not _PUBKEY.fullmatch(holder):
        raise ValueError(f"holder must be a compressed public key, got {holder!r}")
    return holder


class TicketRepository:
    """Current ticket state; writes go through ProvenanceLog and CheckInLog."""

    def __init__(self, store: TicketStore) -> None:
        self.store = store

    def _select(self, template: str, tickets: list[str] | None) -> list[dict]:
        return self.store.select(template % {"values": _values("ticket", tickets)})

    def _run(
        self, *, tickets: list[str] | None = None, event: str | None = None
    ) -> list[TicketRecord]:
        """Tickets (all, the given ticket IRIs, or an event's), with their state."""
        if tickets == []:
            return []
        roots = self.store.select(
            TICKET_ROOTS
            % {
                "values": _values("ticket", tickets)
                if event is None
                else _values("event", [_event_node(event)])
            }
        )
        if not roots:
            return []
        wanted = tickets if event is None else sorted({row["ticket"] for row in roots})
        current = {row["ticket"]: row for row in self._select(CURRENT_OUTPUTS, wanted)}
        transfers = {
            row["ticket"]: int(row["transfers"]) for row in self._select(TRANSFER_COUNTS, wanted)
        }
        check_ins = {row["ticket"]: row["checkin"] for row in self._select(CHECK_INS, wanted)}
        records = [
            TicketRecord(
                iri=row["ticket"],
                mint_outpoint=Outpoint.parse(row["mint"]),
                event=row["event"],
                outpoint=Outpoint.parse(current[row["ticket"]]["outpoint"]),
                holder_pubkey=current[row["ticket"]]["holder"],
                transfer_count=transfers.get(row["ticket"], 0),
                checked_in_at=_datetime(check_ins.get(row["ticket"])),
            )
            for row in roots
            if row["ticket"] in current  # a ticket that left the system has no current output
        ]
        return sorted(records, key=lambda r: (r.event, r.mint_outpoint))

    def get(self, mint_outpoint: Outpoint | str) -> TicketRecord | None:
        found = self._run(tickets=[str(ticket_iri(_outpoint(mint_outpoint)))])
        return found[0] if found else None

    def for_event(self, event: str) -> list[TicketRecord]:
        """The event's tickets (slug or IRI), in mint outpoint order."""
        return self._run(event=event)

    def held_by(self, holder_pubkey: str) -> list[TicketRecord]:
        """Tickets whose current output belongs to ``holder_pubkey``."""
        rows = self.store.select(HELD_BY % {"holder": _holder(holder_pubkey)})
        return self._run(tickets=sorted(row["ticket"] for row in rows))

    def all(self) -> list[TicketRecord]:
        return self._run()

    def count(self, event: str | None = None) -> int:
        node = f"<{_event_node(event)}>" if event is not None else "?event"
        rows = self.store.select(
            PREFIXES
            + "SELECT (COUNT(DISTINCT ?t) AS ?n) WHERE {"
            + f" GRAPH ?g {{ ?t a schema:Ticket ; ct:forEvent {node} }} }}"
        )
        return int(rows[0]["n"])


# --- Ticket outputs ------------------------------------------------------------


@dataclass(frozen=True)
class TicketOutputRecord:
    outpoint: Outpoint
    ticket: Outpoint  # mint outpoint of the ticket it carries
    kind: str  # "mint", "assignment" or "transfer": what created it
    holder_pubkey: str | None
    spent_by: str | None  # txid of the spending transaction


OUTPUTS_QUERY = (
    PREFIXES
    + """\
SELECT ?outpoint ?ticket ?kind ?holder ?spender WHERE {
  GRAPH ?g {
    ?out a ct:TicketOutput ; ct:outpoint ?outpoint ; prov:specializationOf ?ticket ;
         prov:wasGeneratedBy ?activity .
    ?activity a ?kind .
    FILTER(?kind IN (ct:Mint, ct:Assignment, ct:Transfer))
    OPTIONAL { ?out ct:holderPubkey ?holder }
  }
  %(filter)s
  OPTIONAL { GRAPH ?s { ?out prov:wasInvalidatedBy ?spendTx . ?spendTx ct:txid ?spender } }
}
"""
)


class TicketOutputRepository:
    """The outputs that carry tickets, spent and unspent."""

    def __init__(self, store: TicketStore) -> None:
        self.store = store

    def _run(self, filter_: str = "") -> list[TicketOutputRecord]:
        records = [
            TicketOutputRecord(
                outpoint=Outpoint.parse(row["outpoint"]),
                ticket=mint_outpoint_of(row["ticket"]),
                kind=_KINDS[row["kind"]],
                holder_pubkey=row["holder"],
                spent_by=row["spender"],
            )
            for row in self.store.select(OUTPUTS_QUERY % {"filter": filter_})
        ]
        return sorted(records, key=lambda r: r.outpoint)

    def all(self) -> list[TicketOutputRecord]:
        """Every ticket output, spent or not, by outpoint."""
        return self._run()

    def get(self, outpoint: Outpoint | str) -> TicketOutputRecord | None:
        found = self._run(f"FILTER(?out = <{output_iri(_outpoint(outpoint))}>)")
        return found[0] if found else None

    def unspent(self, event: str | None = None) -> list[TicketOutputRecord]:
        """Unspent ticket outputs: the outpoints a chain watcher must follow."""
        filter_ = "FILTER NOT EXISTS { GRAPH ?sp { ?out prov:wasInvalidatedBy ?any } }"
        if event is not None:
            node = _event_node(event)
            filter_ += f"\n  FILTER EXISTS {{ GRAPH ?e {{ ?ticket ct:forEvent <{node}> }} }}"
        return self._run(filter_)

    def of_ticket(self, mint_outpoint: Outpoint | str) -> list[TicketOutputRecord]:
        """Every output the ticket has had, by outpoint (chain order: ProvenanceLog.history)."""
        return self._run(f"FILTER(?ticket = <{ticket_iri(_outpoint(mint_outpoint))}>)")

    def ticket_of(self, outpoint: Outpoint | str) -> Outpoint | None:
        record = self.get(outpoint)
        return record.ticket if record is not None else None

    def spent_by(self, outpoint: Outpoint | str) -> str | None:
        record = self.get(outpoint)
        return record.spent_by if record is not None else None
