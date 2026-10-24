"""DATA-07: a ticket is checked in at most once, enforced by the store."""

from __future__ import annotations

import threading
from datetime import UTC, datetime, timedelta

import pytest
from campus_tickets_data import (
    CheckInLog,
    ProvenanceLog,
    TicketNotAssignedError,
    TicketStore,
    UnknownTicketError,
    checkin_iri,
)
from campus_tickets_model.iri import Outpoint, event_iri, key_iri, output_iri, ticket_iri
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT
from rdflib import RDF, URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, OTHER_MINT = "aa" * 32, "a1" * 32
ASSIGN, ASSIGN2, TRANSFER = "bb" * 32, "b2" * 32, "cc" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
SPRING, WINTER = event_iri("spring-fest-2027"), event_iri("winter-2027")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
DOORS = datetime(2027, 5, 14, 18, 0, tzinfo=UTC)
TICKET = f"{MINT}:0"


@pytest.fixture
def store() -> TicketStore:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(5), organizer=ORG, event=SPRING)
    log.record_mint(OTHER_MINT, range(2), organizer=ORG, event=WINTER)
    log.record_move(
        "assignment", ASSIGN, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=ALICE
    )
    second = f"{MINT}:1"
    log.record_move(
        "assignment", ASSIGN2, mint_outpoint=second, spent=second, vout=0, holder_pubkey=ALICE
    )
    other = f"{OTHER_MINT}:0"
    log.record_move(
        "assignment", "dd" * 32, mint_outpoint=other, spent=other, vout=0, holder_pubkey=BOB
    )
    return store


@pytest.fixture
def checkins(store) -> CheckInLog:
    return CheckInLog(store)


def test_first_check_in_is_accepted_and_recorded(checkins):
    result = checkins.record(TICKET, gate_id="north-1", at=DOORS)
    assert result.accepted
    entry = result.check_in
    assert entry.ticket == Outpoint(MINT, 0)
    assert entry.output == Outpoint(ASSIGN, 0)  # the current output, not the mint output
    assert (entry.holder_pubkey, entry.gate_id, entry.at) == (ALICE, "north-1", DOORS)
    assert entry.event == str(SPRING)
    assert checkins.get(TICKET) == entry
    assert checkins.is_checked_in(TICKET)


def test_second_entry_is_refused_with_the_first_record(checkins):
    first = checkins.record(TICKET, gate_id="north-1", at=DOORS)
    again = checkins.record(TICKET, gate_id="south-2", at=DOORS + timedelta(minutes=20))
    assert not again.accepted
    assert again.check_in == first.check_in  # time and gate of the first entry
    assert checkins.count() == 1


def test_identical_retry_is_still_refused(checkins):
    """Same gate, same second: a double scan must not count as two entries."""
    assert checkins.record(TICKET, gate_id="north-1", at=DOORS).accepted
    assert not checkins.record(TICKET, gate_id="north-1", at=DOORS).accepted


def test_store_refuses_even_without_the_python_api(store, checkins):
    """The guard is in the update itself: a fresh log over the same store sees the entry."""
    checkins.record(TICKET, gate_id="north-1", at=DOORS)
    other_log = CheckInLog(store)
    assert not other_log.record(TICKET, gate_id="south-2", at=DOORS).accepted


def test_two_gates_racing_for_one_ticket(store):
    gates = [f"gate-{n}" for n in range(8)]
    barrier = threading.Barrier(len(gates))
    results = []

    def scan(gate):
        log = CheckInLog(store)  # one log per gate, sharing only the store
        barrier.wait()
        results.append(log.record(TICKET, gate_id=gate, at=DOORS))

    threads = [threading.Thread(target=scan, args=(gate,)) for gate in gates]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    winners = [r for r in results if r.accepted]
    assert len(winners) == 1
    assert {r.check_in for r in results} == {winners[0].check_in}
    stored = store.get_graph(str(checkin_iri(TICKET)))
    assert len(list(stored.objects(checkin_iri(TICKET), CT.gateId))) == 1


def test_checked_in_graph_is_prov(store, checkins):
    checkins.record(TICKET, gate_id="north-1", at=DOORS)
    activity = checkin_iri(TICKET)
    graph = store.get_graph(str(activity))
    assert (activity, RDF.type, PROV.Activity) in graph
    assert (activity, RDF.type, CT.CheckIn) in graph
    assert (activity, PROV.used, output_iri(f"{ASSIGN}:0")) in graph
    assert (activity, CT.ticket, ticket_iri(TICKET)) in graph
    assert (activity, PROV.wasAssociatedWith, key_iri(ALICE)) in graph
    assert (activity, CT.forEvent, SPRING) in graph
    assert str(activity) == f"https://campus-tickets.example/checkin/{TICKET}"


def test_check_ins_do_not_show_up_as_transactions(store, checkins):
    before = ProvenanceLog(store).transactions()
    checkins.record(TICKET, gate_id="north-1", at=DOORS)
    assert ProvenanceLog(store).transactions() == before
    assert all(len(txid) == 64 for txid in before)


def test_check_in_follows_the_ticket_after_a_transfer(store, checkins):
    ProvenanceLog(store).record_move(
        "transfer", TRANSFER, mint_outpoint=TICKET, spent=f"{ASSIGN}:0", vout=0, holder_pubkey=BOB
    )
    entry = checkins.record(TICKET, gate_id="north-1", at=DOORS).check_in
    assert (entry.output, entry.holder_pubkey) == (Outpoint(TRANSFER, 0), BOB)


def test_unknown_and_unassigned_tickets(checkins):
    with pytest.raises(UnknownTicketError):
        checkins.record("ee" * 32 + ":0", gate_id="north-1", at=DOORS)
    with pytest.raises(TicketNotAssignedError):
        checkins.record(f"{MINT}:4", gate_id="north-1", at=DOORS)
    assert checkins.count() == 0


@pytest.mark.parametrize(
    ("gate_id", "at"),
    [
        ("north gate", DOORS),
        ("", DOORS),
        (None, DOORS),
        ("north-1", datetime(2027, 5, 14, 18, 0)),  # naive
        ("north-1", "2027-05-14T18:00:00Z"),
    ],
)
def test_bad_input(checkins, gate_id, at):
    with pytest.raises(ValueError):
        checkins.record(TICKET, gate_id=gate_id, at=at)
    assert not checkins.is_checked_in(TICKET)


def test_bad_outpoint(checkins):
    with pytest.raises(ValueError):
        checkins.record("nope", gate_id="north-1", at=DOORS)
    with pytest.raises(ValueError):
        checkins.get("nope")


def test_queries_per_event_in_entry_order(checkins):
    second = f"{MINT}:1"
    checkins.record(second, gate_id="south-2", at=DOORS + timedelta(minutes=5))
    checkins.record(TICKET, gate_id="north-1", at=DOORS)
    checkins.record(f"{OTHER_MINT}:0", gate_id="north-1", at=DOORS - timedelta(days=90))
    spring = checkins.check_ins(SPRING)
    assert [c.ticket for c in spring] == [Outpoint(MINT, 0), Outpoint(MINT, 1)]
    assert checkins.count(SPRING) == 2
    assert checkins.count(str(WINTER)) == 1
    assert checkins.count(event_iri("nothing")) == 0
    assert [c.event for c in checkins.check_ins()] == [str(WINTER), str(SPRING), str(SPRING)]


def test_nothing_checked_in(checkins):
    assert checkins.get(TICKET) is None
    assert not checkins.is_checked_in(TICKET)
    assert checkins.check_ins() == []


def test_check_ins_survive_a_reopened_store(tmp_path):
    path = tmp_path / "store"
    store = TicketStore(path)
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(1), organizer=ORG, event=SPRING)
    log.record_move(
        "assignment", ASSIGN, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=ALICE
    )
    CheckInLog(store).record(TICKET, gate_id="north-1", at=DOORS)
    store.flush()
    del store, log
    reopened = TicketStore(path)
    assert not CheckInLog(reopened).record(TICKET, gate_id="south-2", at=DOORS).accepted
    assert CheckInLog(reopened).get(TICKET).gate_id == "north-1"
