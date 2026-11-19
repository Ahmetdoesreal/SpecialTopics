"""DATA-10: per-ticket transfer history and hourly gate entries of an event."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

import pytest
from campus_tickets_data import (
    CheckInLog,
    HourlyEntries,
    ProvenanceLog,
    TicketReport,
    TicketStore,
    checkin_times_query,
    transfer_history_query,
)
from campus_tickets_model.iri import event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

ORG = URIRef("https://campus-tickets.example/org/music-club")
SPRING, WINTER = event_iri("spring-fest-2027"), event_iri("winter-2027")
SPRING_MINT, WINTER_MINT = "aa" * 32, "bb" * 32
ALICE, BOB, CAROL = "02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32
T0 = datetime(2027, 5, 1, 12, tzinfo=UTC)
ISTANBUL = ZoneInfo("Europe/Istanbul")


def txid(n: int) -> str:
    return f"{n:064x}"


@pytest.fixture
def store() -> TicketStore:
    """Spring: 4 tickets. #0 assigned to Alice, then sold to Bob (150), then Carol (120);
    #1 assigned to Alice; #2, #3 never assigned. Winter: 1 ticket assigned to Bob."""
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(SPRING_MINT, range(4), organizer=ORG, event=SPRING, at=T0)
    log.record_mint(WINTER_MINT, range(1), organizer=ORG, event=WINTER, at=T0)
    t0 = f"{SPRING_MINT}:0"
    log.record_move(
        "assignment",
        txid(1),
        mint_outpoint=t0,
        spent=t0,
        vout=0,
        holder_pubkey=ALICE,
        at=T0 + timedelta(hours=1),
        block_height=100,
    )
    log.record_move(
        "transfer",
        txid(2),
        mint_outpoint=t0,
        spent=f"{txid(1)}:0",
        vout=0,
        holder_pubkey=BOB,
        at=T0 + timedelta(days=1),
        price=Decimal("150"),
    )
    # The second transfer was recorded with no time: chain order, not time, sorts it.
    log.record_move(
        "transfer",
        txid(3),
        mint_outpoint=t0,
        spent=f"{txid(2)}:0",
        vout=1,
        holder_pubkey=CAROL,
        price=Decimal("120.50"),
    )
    t1 = f"{SPRING_MINT}:1"
    log.record_move(
        "assignment", txid(4), mint_outpoint=t1, spent=t1, vout=0, holder_pubkey=ALICE, at=T0
    )
    w0 = f"{WINTER_MINT}:0"
    log.record_move(
        "assignment", txid(5), mint_outpoint=w0, spent=w0, vout=0, holder_pubkey=BOB, at=T0
    )
    return store


# --- transfer history ----------------------------------------------------------------


def test_every_ticket_of_the_event_with_its_moves(store):
    history = TicketReport(store).transfer_history(SPRING)
    assert [t.ticket_id for t in history] == [f"{SPRING_MINT}:{v}" for v in range(4)]
    assert [t.transfer_count for t in history] == [2, 0, 0, 0]
    assert [len(t.moves) for t in history] == [3, 1, 0, 0]
    assert [t.holder_pubkey for t in history] == [CAROL, ALICE, None, None]


def test_moves_in_chain_order_with_holders_prices_and_times(store):
    first = TicketReport(store).transfer_history(SPRING)[0]
    assert [m.kind for m in first.moves] == ["assignment", "transfer", "transfer"]
    assert [(m.from_pubkey, m.to_pubkey) for m in first.moves] == [
        (None, ALICE),
        (ALICE, BOB),
        (BOB, CAROL),
    ]
    assert [m.price for m in first.moves] == [None, Decimal("150"), Decimal("120.50")]
    assert first.moves[0].at == T0 + timedelta(hours=1)
    assert first.moves[0].block_height == 100
    assert first.moves[2].at is None
    assert first.moves[2].outpoint == f"{txid(3)}:1"


def test_as_dict_is_json_ready(store):
    row = TicketReport(store).transfer_history(SPRING)[0].as_dict()
    assert row["ticket_id"] == f"{SPRING_MINT}:0"
    assert row["transfer_count"] == 2
    assert row["moves"][0] == {
        "kind": "assignment",
        "txid": txid(1),
        "outpoint": f"{txid(1)}:0",
        "from_pubkey": None,
        "to_pubkey": ALICE,
        "at": "2027-05-01T13:00:00Z",
        "block_height": 100,
        "price": None,
    }
    assert row["moves"][2]["price"] == 120.5


def test_other_events_and_unknown_events(store):
    winter = TicketReport(store).transfer_history(WINTER)
    assert [(t.ticket_id, t.holder_pubkey) for t in winter] == [(f"{WINTER_MINT}:0", BOB)]
    assert TicketReport(store).transfer_history(event_iri("jazz-2027")) == []


@pytest.mark.parametrize("bad", ["not-an-iri", "https://x/a b", "https://x/>"])
def test_rejects_non_iris(store, bad):
    with pytest.raises(ValueError):
        TicketReport(store).transfer_history(bad)
    with pytest.raises(ValueError):
        transfer_history_query(bad)
    with pytest.raises(ValueError):
        checkin_times_query(bad)


# --- hourly entries --------------------------------------------------------------------


@pytest.fixture
def gate_store() -> TicketStore:
    """Spring: 6 assigned tickets checked in 18:05, 18:40 (north), 18:59 (south),
    20:10 (north), 20:15, 20:59 (south) UTC; no one between 19:00 and 20:00."""
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(SPRING_MINT, range(6), organizer=ORG, event=SPRING)
    log.record_mint(WINTER_MINT, range(1), organizer=ORG, event=WINTER)
    gates = CheckInLog(store, log)
    entries = [
        ("north-1", 18, 5),
        ("north-1", 18, 40),
        ("south-1", 18, 59),
        ("north-1", 20, 10),
        ("south-1", 20, 15),
        ("south-1", 20, 59),
    ]
    for vout, (gate, hour, minute) in enumerate(entries):
        ticket = f"{SPRING_MINT}:{vout}"
        log.record_move(
            "assignment",
            txid(10 + vout),
            mint_outpoint=ticket,
            spent=ticket,
            vout=0,
            holder_pubkey=ALICE,
        )
        at = datetime(2027, 5, 14, hour, minute, tzinfo=UTC)
        assert gates.record(ticket, gate_id=gate, at=at).accepted
    w0 = f"{WINTER_MINT}:0"
    log.record_move("assignment", txid(30), mint_outpoint=w0, spent=w0, vout=0, holder_pubkey=BOB)
    gates.record(w0, gate_id="north-1", at=datetime(2027, 12, 1, 9, tzinfo=UTC))
    return store


def test_entries_per_hour_with_gaps_filled(gate_store):
    hours = TicketReport(gate_store).hourly_entries(SPRING)
    assert [(h.hour, h.count) for h in hours] == [
        (datetime(2027, 5, 14, 18, tzinfo=UTC), 3),
        (datetime(2027, 5, 14, 19, tzinfo=UTC), 0),
        (datetime(2027, 5, 14, 20, tzinfo=UTC), 3),
    ]
    assert hours[0].by_gate == {"north-1": 2, "south-1": 1}
    assert hours[1].by_gate == {}
    assert hours[2].by_gate == {"north-1": 1, "south-1": 2}
    assert sum(h.count for h in hours) == 6


def test_without_gap_filling(gate_store):
    hours = TicketReport(gate_store).hourly_entries(SPRING, fill_gaps=False)
    assert [h.hour.hour for h in hours] == [18, 20]


def test_hours_in_the_events_time_zone(gate_store):
    hours = TicketReport(gate_store).hourly_entries(SPRING, tz=ISTANBUL)
    assert [h.hour.isoformat() for h in hours] == [
        "2027-05-14T21:00:00+03:00",
        "2027-05-14T22:00:00+03:00",
        "2027-05-14T23:00:00+03:00",
    ]
    half = TicketReport(gate_store).hourly_entries(
        SPRING, tz=timezone(timedelta(hours=5, minutes=30))
    )
    # 18:05 -> 23:35 and 18:40 -> 00:10 next day: the half-hour offset splits UTC hours.
    assert sum(h.count for h in half) == 6
    assert half[0].hour.isoformat() == "2027-05-14T23:00:00+05:30"


def test_as_dict_and_empty_events(gate_store):
    first = TicketReport(gate_store).hourly_entries(SPRING)[0]
    assert first.as_dict() == {
        "hour": "2027-05-14T18:00:00Z",
        "count": 3,
        "by_gate": {"north-1": 2, "south-1": 1},
    }
    assert TicketReport(gate_store).hourly_entries(event_iri("jazz-2027")) == []
    assert TicketReport(gate_store).hourly_entries(WINTER) == [
        HourlyEntries(datetime(2027, 12, 1, 9, tzinfo=UTC), 1, {"north-1": 1})
    ]


def test_dst_change_neither_repeats_nor_skips_an_hour():
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(SPRING_MINT, range(2), organizer=ORG, event=SPRING)
    gates = CheckInLog(store, log)
    berlin = ZoneInfo("Europe/Berlin")
    # 2027-10-31 03:00 CEST -> 02:00 CET: 00:30 and 02:30 UTC are 4 local hour slots apart.
    for vout, at in enumerate(
        [datetime(2027, 10, 30, 23, 30, tzinfo=UTC), datetime(2027, 10, 31, 2, 30, tzinfo=UTC)]
    ):
        ticket = f"{SPRING_MINT}:{vout}"
        log.record_move(
            "assignment",
            txid(40 + vout),
            mint_outpoint=ticket,
            spent=ticket,
            vout=0,
            holder_pubkey=ALICE,
        )
        gates.record(ticket, gate_id="north-1", at=at)
    hours = TicketReport(store).hourly_entries(SPRING, tz=berlin)
    utc_hours = [h.hour.astimezone(UTC).hour for h in hours]
    assert utc_hours == [23, 0, 1, 2]
    assert [h.count for h in hours] == [1, 0, 0, 1]
