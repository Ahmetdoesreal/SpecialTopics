"""DATA-11: report numbers checked against counts made by hand, and query speed.

The DATA-11 dataset is one event with 50 tickets, 10 of them transferred (1-3
times each, sometimes back to an earlier holder) and 40 checked in (3 of them
twice, which the store refuses), next to a second event so that nothing leaks
between events. ``report_plan`` counts the expected numbers in plain Python.
"""

from __future__ import annotations

import time
from collections import Counter
from datetime import UTC, timedelta

import pytest
from campus_tickets_data import EventTicketCounts, TicketReport, TicketStore
from campus_tickets_data.reports import LEGACY_COUNTS_QUERY
from report_plan import load, plan_event

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

SEEDS = [11, 23, 47]


def dataset(seed: int):
    main = plan_event(seed)
    other = plan_event(
        seed + 1000, slug="caz-gecesi-2027", minted=20, transferred=5, used=12, unassigned=2
    )
    store = TicketStore()
    refused = load(store, main, other, seed=seed)
    return store, main, other, refused


@pytest.fixture(scope="module", params=SEEDS, ids=[f"seed {s}" for s in SEEDS])
def data(request):
    return dataset(request.param)


def test_the_plan_has_the_dataset_totals(data):
    _, main, other, refused = data
    assert (main.minted(), main.transferred(), main.used()) == (50, 10, 40)
    assert main.transfers() >= 10  # some tickets move more than once
    assert (other.minted(), other.transferred(), other.used()) == (20, 5, 12)
    assert refused == {"checkin": 6}  # three second attempts per event, all refused


def test_counts_match_the_hand_count(data):
    store, main, other, _ = data
    expected = sorted(
        (
            EventTicketCounts(str(plan.iri), plan.minted(), plan.transferred(), plan.used())
            for plan in (main, other)
        ),
        key=lambda row: row.event,
    )
    report = TicketReport(store)
    assert report.ticket_counts() == expected
    assert report.counts_for(main.iri) == EventTicketCounts(str(main.iri), 50, 10, 40)


def test_the_new_query_gives_the_old_querys_rows(data):
    store = data[0]
    old = store.select(LEGACY_COUNTS_QUERY)
    new = TicketReport(store).ticket_counts()
    assert [(r["event"], int(r["minted"]), int(r["transferred"]), int(r["used"])) for r in old] == [
        (r.event, r.minted, r.transferred, r.used) for r in new
    ]


def test_transfer_history_matches_the_plan(data):
    store, main, _, _ = data
    history = TicketReport(store).transfer_history(main.iri)
    assert len(history) == 50
    by_vout = {int(t.ticket_id.rsplit(":", 1)[1]): t for t in history}
    for ticket in main.tickets:
        moves = by_vout[ticket.vout].moves
        assert [m.to_pubkey for m in moves] == list(ticket.holders)
        assert by_vout[ticket.vout].transfer_count == ticket.transfers
        assert by_vout[ticket.vout].holder_pubkey == main.holder_of(ticket.vout)
        prices = [None if m.price is None else int(m.price) for m in moves if m.kind == "transfer"]
        assert prices == list(ticket.prices)
    assert sum(t.transfer_count for t in history) == main.transfers()
    assert sum(1 for t in history if t.transfer_count > 0) == main.transferred()


def test_hourly_entries_match_the_plan(data):
    store, main, _, _ = data
    hours = TicketReport(store).hourly_entries(main.iri, fill_gaps=False)
    assert {h.hour: h.count for h in hours} == dict(main.entries_by_hour())
    gates = Counter()
    for hour in hours:
        gates.update(hour.by_gate)
    assert gates == main.entries_by_gate()
    assert sum(h.count for h in hours) == 40  # refused second attempts are not entries
    filled = TicketReport(store).hourly_entries(main.iri)
    assert sum(h.count for h in filled) == 40
    steps = [b.hour - a.hour for a, b in zip(filled, filled[1:], strict=False)]
    assert set(steps) <= {timedelta(hours=1)}
    assert all(h.hour.tzinfo == UTC for h in filled)


def test_an_event_without_tickets_counts_zero(data):
    store = data[0]
    from campus_tickets_model.iri import event_iri

    empty = event_iri("bos-etkinlik")
    assert TicketReport(store).counts_for(empty) == EventTicketCounts(str(empty), 0, 0, 0)


# --- Speed ---------------------------------------------------------------------------------

# Generous for a CI runner; the DATA-09 query took 2.3 s (all) and 0.75 s (one event).
BUDGET_S = {"all": 0.25, "one": 0.15}


@pytest.fixture(scope="module")
def full_store():
    """Three sold-out events of 300 tickets, as at the end of a season."""
    plans = [
        plan_event(
            seed, slug=f"etkinlik-{seed}", minted=300, transferred=120, used=240, unassigned=10
        )
        for seed in (1, 2, 3)
    ]
    store = TicketStore()
    load(store, *plans, seed=99)
    return store, plans


def best_of(runs, fn):
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        result = fn()
        times.append(time.perf_counter() - start)
    return min(times), result


def test_counts_on_three_full_events_are_fast_and_right(full_store):
    store, plans = full_store
    report = TicketReport(store)
    took, rows = best_of(3, report.ticket_counts)
    assert [(r.minted, r.transferred, r.used) for r in rows] == [
        (p.minted(), p.transferred(), p.used()) for p in sorted(plans, key=lambda p: str(p.iri))
    ]
    assert took < BUDGET_S["all"], f"ticket_counts took {took:.3f} s"
    took, one = best_of(3, lambda: report.counts_for(plans[0].iri))
    assert (one.minted, one.transferred, one.used) == (300, 120, 240)
    assert took < BUDGET_S["one"], f"counts_for took {took:.3f} s"


def test_the_new_query_is_much_faster_than_the_old_one(full_store):
    store, _ = full_store
    old, old_rows = best_of(1, lambda: store.select(LEGACY_COUNTS_QUERY))
    new, new_rows = best_of(3, TicketReport(store).ticket_counts)
    assert [int(r["used"]) for r in old_rows] == [r.used for r in new_rows]
    assert new * 10 < old, f"new {new:.3f} s vs old {old:.3f} s"
