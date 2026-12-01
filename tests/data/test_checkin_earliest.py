"""API-12 (data side): offline entries arrive late and in any order; the earliest wins.

``CheckInLog.record_earliest`` keeps one check-in per ticket, the earliest in
time, and ``ProvenanceLog.held_at`` finds the output (and holder) a ticket had at
the moment of an offline entry.
"""

from __future__ import annotations

import random
import threading
from datetime import UTC, datetime, timedelta

import pytest
from campus_tickets_data import (
    CheckInLog,
    ProvenanceLog,
    TicketNotAssignedError,
    TicketStore,
    UnknownTicketError,
)
from campus_tickets_model.iri import Outpoint, event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT = "aa" * 32
ASSIGN, TRANSFER = "bb" * 32, "cc" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
SPRING = event_iri("spring-fest-2027")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
SOLD = datetime(2027, 5, 1, 12, tzinfo=UTC)
RESOLD = datetime(2027, 5, 14, 19, tzinfo=UTC)
DOORS = datetime(2027, 5, 14, 18, 0, tzinfo=UTC)
TICKET = f"{MINT}:0"


@pytest.fixture
def log() -> ProvenanceLog:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=SPRING)
    log.record_move(
        "assignment",
        ASSIGN,
        mint_outpoint=TICKET,
        spent=TICKET,
        vout=0,
        holder_pubkey=ALICE,
        at=SOLD,
    )
    return log


@pytest.fixture
def checkins(log) -> CheckInLog:
    return CheckInLog(log.store, log)


def test_the_first_entry_is_written(checkins):
    result = checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS)
    assert result.accepted and result.superseded is None
    assert (result.check_in.gate_id, result.check_in.at) == ("north-1", DOORS)
    assert result.check_in.holder_pubkey == ALICE


def test_a_later_or_equal_entry_loses_to_the_stored_one(checkins):
    checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS)
    for later in (DOORS, DOORS + timedelta(seconds=1), DOORS + timedelta(hours=2)):
        result = checkins.record_earliest(TICKET, gate_id="south_2", at=later)
        assert not result.accepted
        assert (result.check_in.gate_id, result.check_in.at) == ("north-1", DOORS)
    assert checkins.count() == 1


def test_an_earlier_entry_replaces_the_stored_one(checkins):
    checkins.record(TICKET, gate_id="north-1", at=DOORS + timedelta(minutes=10))  # online
    result = checkins.record_earliest(TICKET, gate_id="south_2", at=DOORS)  # synced later
    assert result.accepted
    assert (result.superseded.gate_id, result.superseded.at) == (
        "north-1",
        DOORS + timedelta(minutes=10),
    )
    stored = checkins.get(TICKET)
    assert (stored.gate_id, stored.at) == ("south_2", DOORS)
    assert checkins.count() == 1  # still one check-in for the ticket
    assert checkins.is_checked_in(TICKET)
    # An online check-in after that is refused with the earlier entry's time.
    again = checkins.record(TICKET, gate_id="north-1", at=DOORS + timedelta(hours=1))
    assert not again.accepted and again.check_in.at == DOORS


def test_the_entry_is_checked_against_the_holder_at_that_moment(log, checkins):
    log.record_move(
        "transfer",
        TRANSFER,
        mint_outpoint=TICKET,
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=BOB,
        at=RESOLD,
    )
    assert log.held_at(TICKET, DOORS).holder_pubkey == ALICE
    assert log.held_at(TICKET, RESOLD).holder_pubkey == BOB
    assert log.held_at(TICKET, SOLD - timedelta(seconds=1)) is None  # not sold yet
    early = checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS)
    assert (early.check_in.holder_pubkey, early.check_in.output) == (
        ALICE,
        Outpoint.parse(f"{ASSIGN}:0"),
    )


def test_an_explicit_output_is_recorded(log, checkins):
    with pytest.raises(TicketNotAssignedError):  # not one of the ticket's outputs
        checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS, output=f"{'dd' * 32}:0")
    with pytest.raises(TicketNotAssignedError):
        checkins.record_earliest(f"{MINT}:1", gate_id="north-1", at=DOORS)  # never sold
    result = checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS, output=f"{ASSIGN}:0")
    assert result.check_in.output == Outpoint.parse(f"{ASSIGN}:0")


def test_bad_input(checkins):
    with pytest.raises(UnknownTicketError):
        checkins.record_earliest(f"{'ee' * 32}:0", gate_id="north-1", at=DOORS)
    with pytest.raises(ValueError):
        checkins.record_earliest(TICKET, gate_id="north 1", at=DOORS)
    with pytest.raises(ValueError):
        checkins.record_earliest(TICKET, gate_id="north-1", at=DOORS.replace(tzinfo=None))


def test_racing_entries_leave_the_earliest(checkins):
    times = [DOORS + timedelta(seconds=s) for s in random.Random(7).sample(range(3600), 12)]
    barrier = threading.Barrier(len(times))

    def send(at, gate):
        barrier.wait()
        checkins.record_earliest(TICKET, gate_id=gate, at=at)

    threads = [threading.Thread(target=send, args=(at, f"gate-{i}")) for i, at in enumerate(times)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    stored = checkins.get(TICKET)
    assert stored.at == min(times)
    assert stored.gate_id == f"gate-{times.index(min(times))}"
    assert checkins.count() == 1


def test_any_arrival_order_ends_with_the_earliest(log):
    times = [DOORS + timedelta(minutes=m) for m in (40, 5, 22, 5, 61, 3, 18)]
    for seed in range(5):
        order = list(enumerate(times))
        random.Random(seed).shuffle(order)
        checkins = CheckInLog(TicketStore(), None)
        fresh = ProvenanceLog(checkins.store)
        checkins.provenance = fresh
        fresh.record_mint(MINT, range(1), organizer=ORG, event=SPRING)
        fresh.record_move(
            "assignment", ASSIGN, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=ALICE
        )
        for index, at in order:
            checkins.record_earliest(TICKET, gate_id=f"g{index}", at=at)
        stored = checkins.get(TICKET)
        assert stored.at == min(times)
        assert stored.gate_id in {f"g{i}" for i, t in enumerate(times) if t == min(times)}
