"""DATA-09: minted, transferred and used tickets per event, counted with SPARQL."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from campus_tickets_data import (
    CheckInLog,
    EventTicketCounts,
    ProvenanceLog,
    TicketReport,
    TicketStore,
)
from campus_tickets_model.iri import event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

ORG = URIRef("https://campus-tickets.example/org/music-club")
SPRING, WINTER, EMPTY = (event_iri(e) for e in ("spring-fest-2027", "winter-2027", "jazz-2027"))
SPRING_MINT, WINTER_MINT = "aa" * 32, "bb" * 32
ALICE, BOB, CAROL = "02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32
DOORS = datetime(2027, 5, 14, 18, tzinfo=UTC)


def txid(n: int) -> str:
    return f"{n:064x}"


class Chain:
    """Records moves the way the API will: one tx per move, the ticket at vout 0."""

    def __init__(self, log: ProvenanceLog) -> None:
        self.log = log
        self.n = 1

    def move(self, kind: str, mint: str, spent: str, holder: str) -> str:
        tx = txid(self.n)
        self.n += 1
        self.log.record_move(
            kind, tx, mint_outpoint=mint, spent=spent, vout=0, holder_pubkey=holder
        )
        return f"{tx}:0"


@pytest.fixture
def store() -> TicketStore:
    """Spring: 6 tickets; 4 assigned, 2 of those transferred (one twice), 3 used.
    Winter: 2 tickets, 1 assigned, nothing transferred or used."""
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(SPRING_MINT, range(6), organizer=ORG, event=SPRING)
    log.record_mint(WINTER_MINT, range(2), organizer=ORG, event=WINTER)
    chain = Chain(log)
    spring = [f"{SPRING_MINT}:{v}" for v in range(6)]
    held = {t: chain.move("assignment", t, t, ALICE) for t in spring[:4]}
    # Ticket 0 is transferred twice, ticket 1 once: two tickets count as transferred.
    out = chain.move("transfer", spring[0], held[spring[0]], BOB)
    chain.move("transfer", spring[0], out, CAROL)
    chain.move("transfer", spring[1], held[spring[1]], BOB)
    winter = f"{WINTER_MINT}:0"
    chain.move("assignment", winter, winter, BOB)

    gates = CheckInLog(store, log)
    for ticket in spring[:3]:
        assert gates.record(ticket, gate_id="north-1", at=DOORS).accepted
    return store


def test_counts_per_event(store):
    assert TicketReport(store).ticket_counts() == [
        EventTicketCounts(str(SPRING), minted=6, transferred=2, used=3),
        EventTicketCounts(str(WINTER), minted=2, transferred=0, used=0),
    ]


def test_counts_for_one_event(store):
    report = TicketReport(store)
    assert report.counts_for(WINTER) == EventTicketCounts(str(WINTER), 2, 0, 0)
    assert report.counts_for(str(SPRING)).as_dict() == {
        "event": str(SPRING),
        "minted": 6,
        "transferred": 2,
        "used": 3,
    }


def test_event_without_tickets_counts_zero(store):
    report = TicketReport(store)
    assert report.counts_for(EMPTY) == EventTicketCounts(str(EMPTY), 0, 0, 0)
    assert str(EMPTY) not in {row.event for row in report.ticket_counts()}


def test_empty_store():
    assert TicketReport(TicketStore()).ticket_counts() == []


def test_assignment_alone_is_not_a_transfer():
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(SPRING_MINT, range(2), organizer=ORG, event=SPRING)
    Chain(log).move("assignment", f"{SPRING_MINT}:0", f"{SPRING_MINT}:0", ALICE)
    assert TicketReport(store).counts_for(SPRING).transferred == 0


def test_a_check_in_after_a_transfer_counts_once(store):
    """Ticket 0 was transferred twice and used: one ticket in each column."""
    counts = TicketReport(store).counts_for(SPRING)
    assert (counts.transferred, counts.used) == (2, 3)


def test_counts_match_the_check_in_log(store):
    gates = CheckInLog(store)
    for row in TicketReport(store).ticket_counts():
        assert row.used == gates.count(row.event)


def test_counts_follow_new_writes(store):
    report = TicketReport(store)
    ProvenanceLog(store).record_mint("cc" * 32, range(4), organizer=ORG, event=WINTER)
    assert report.counts_for(WINTER).minted == 6


@pytest.mark.parametrize(
    "bad",
    [
        "spring-fest-2027",
        "https://campus-tickets.example/event/x> } UNION { ?s ?p ?o",
        "https://campus-tickets.example/event/a b",
        "urn:event:1",
    ],
)
def test_event_must_be_a_plain_iri(store, bad):
    with pytest.raises(ValueError, match="event IRI"):
        TicketReport(store).counts_for(bad)
