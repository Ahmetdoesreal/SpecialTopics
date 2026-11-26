"""DATA-06: unconfirmed spends, dropped spends and reorgs in the store sync."""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

import pytest
from campus_tickets_data import Attention, TicketStore, UtxoSync
from campus_tickets_data.provenance import ProvenanceLog
from campus_tickets_data.utxo_sync import STUCK_AFTER_S
from campus_tickets_model.iri import Outpoint, event_iri, tx_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, ASSIGN, BUMP, SWEEP, THIEF = ("aa" * 32, "bb" * 32, "b2" * 32, "dd" * 32, "ee" * 32)
ORG = URIRef("https://campus-tickets.example/org/music-club")
ALICE = "02" + "11" * 32
START = datetime(2027, 5, 14, 18, 0, tzinfo=UTC)
BLOCK_A, BLOCK_B = "0a" * 32, "0b" * 32


@dataclass(frozen=True)
class Event:
    kind: str
    outpoint: str
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None


class Clock:
    def __init__(self) -> None:
        self.now = START

    def __call__(self) -> float:
        return self.now.timestamp()

    def advance(self, **delta) -> None:
        self.now += timedelta(**delta)


@pytest.fixture
def store() -> TicketStore:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=event_iri("bahar"), block_height=1000)
    # Ticket 0 is assigned to Alice; the API recorded the move before broadcasting it.
    log.record_move(
        "assignment",
        ASSIGN,
        mint_outpoint=f"{MINT}:0",
        spent=f"{MINT}:0",
        vout=0,
        holder_pubkey=ALICE,
    )
    return store


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def sync(store, clock) -> UtxoSync:
    return UtxoSync(store, clock=clock)


T0 = f"{MINT}:0"  # spent by the recorded assignment ASSIGN
T1 = f"{MINT}:1"  # unassigned: any spend of it is external


def mempool(outpoint, txid):
    return Event("mempool", outpoint, txid)


def dropped(outpoint, txid):
    return Event("dropped", outpoint, txid)


def confirmed(outpoint, txid, block=BLOCK_A, height=1010):
    return Event("confirmed", outpoint, txid, height, block)


def reorged(outpoint, txid, block=BLOCK_A, height=1010):
    return Event("reorged", outpoint, txid, height, block)


# --- Dropped spends ------------------------------------------------------------


def test_a_pending_spend_that_leaves_the_mempool_is_dropped(sync):
    sync.apply(mempool(T0, ASSIGN))
    result = sync.apply(dropped(T0, ASSIGN))
    assert result.action == "dropped"
    state = sync.state(T0)
    assert (state.status, state.spending_txid, state.seen_at) == ("dropped", ASSIGN, START)
    assert Outpoint.parse(T0) in sync.watch_list()  # a rebroadcast must still be seen


@pytest.mark.parametrize(
    ("before", "event"),
    [
        ([], dropped(T0, ASSIGN)),  # never seen
        ([mempool(T0, BUMP)], dropped(T0, ASSIGN)),  # another spend is pending now
        ([mempool(T0, ASSIGN), confirmed(T0, ASSIGN)], dropped(T0, ASSIGN)),  # mined meanwhile
        ([mempool(T0, ASSIGN), dropped(T0, ASSIGN)], dropped(T0, ASSIGN)),  # repeated
    ],
)
def test_a_dropped_event_for_another_state_changes_nothing(sync, before, event):
    sync.apply_all(before)
    state = sync.state(T0)
    assert sync.apply(event).action == "ignored"
    assert sync.state(T0) == state


def test_a_rebroadcast_keeps_its_first_sighting(sync, clock):
    sync.apply(mempool(T0, ASSIGN))
    clock.advance(hours=2)
    sync.apply(dropped(T0, ASSIGN))
    clock.advance(hours=1)
    assert sync.apply(mempool(T0, ASSIGN)).action == "pending"
    assert sync.state(T0).seen_at == START
    clock.advance(hours=1)
    sync.apply(mempool(T0, ASSIGN))  # the same news again
    assert sync.state(T0).seen_at == START


def test_a_replacement_is_a_new_spend_with_a_new_sighting(sync, clock):
    sync.apply(mempool(T0, ASSIGN))
    clock.advance(minutes=30)
    assert sync.apply(mempool(T0, BUMP)).action == "replaced"
    assert sync.state(T0).seen_at == START + timedelta(minutes=30)


def test_a_dropped_spend_can_still_confirm(sync):
    sync.apply_all([mempool(T0, ASSIGN), dropped(T0, ASSIGN)])
    assert sync.apply(confirmed(T0, ASSIGN)).action == "confirmed"
    assert sync.state(T0).status == "confirmed"


# --- Reorgs ------------------------------------------------------------------------


def test_a_reorg_undoes_only_the_confirmation_it_names(sync):
    sync.apply(confirmed(T0, ASSIGN, BLOCK_A))
    assert sync.apply(reorged(T0, THIEF, BLOCK_A)).action == "ignored"  # another spender
    assert sync.apply(reorged(T0, ASSIGN, BLOCK_B)).action == "ignored"  # another block
    assert sync.state(T0).status == "confirmed"
    assert sync.apply(reorged(T0, ASSIGN, BLOCK_A)).action == "reorged"
    assert sync.state(T0) is None
    assert sync.apply(reorged(T0, ASSIGN, BLOCK_A)).action == "ignored"  # repeated


def test_a_spend_confirmed_again_in_the_new_chain_is_not_undone_by_a_late_reorg(sync):
    # The watcher saw: confirmed in A, reorged out of A, confirmed in B; the reorg
    # event for A arrives last (a consumer replaying out of order).
    sync.apply(confirmed(T0, ASSIGN, BLOCK_A))
    sync.apply(confirmed(T0, ASSIGN, BLOCK_B, height=1011))
    assert sync.apply(reorged(T0, ASSIGN, BLOCK_A)).action == "ignored"
    state = sync.state(T0)
    assert (state.status, state.block_hash, state.block_height) == ("confirmed", BLOCK_B, 1011)


def test_a_reorged_external_spend_keeps_no_graph_and_can_come_back(store, sync):
    sync.apply(confirmed(T1, SWEEP))
    assert store.has_graph(str(tx_iri(SWEEP)))
    sync.apply(reorged(T1, SWEEP))
    assert not store.has_graph(str(tx_iri(SWEEP)))
    sync.apply(mempool(T1, SWEEP))  # back in the mempool after the reorg
    assert sync.state(T1).status == "pending"
    assert sync.apply(confirmed(T1, SWEEP, BLOCK_B)).action == "external_spend"
    assert store.has_graph(str(tx_iri(SWEEP)))


def test_a_confirmation_by_another_spend_without_a_reorg_event_replaces_the_old_one(store, sync):
    # The reorg event for SWEEP was missed (deeper than the watcher remembers).
    sync.apply(confirmed(T1, SWEEP, BLOCK_A))
    assert sync.apply(confirmed(T1, THIEF, BLOCK_B)).action == "external_spend"
    assert not store.has_graph(str(tx_iri(SWEEP)))
    assert sync.state(T1).spending_txid == THIEF


def test_a_reorg_that_lets_a_double_spend_win_shows_as_a_conflict(sync):
    sync.apply(confirmed(T0, ASSIGN, BLOCK_A))
    sync.apply(reorged(T0, ASSIGN, BLOCK_A))
    assert sync.apply(confirmed(T0, THIEF, BLOCK_B)).action == "conflict"
    assert sync.move_status(f"{MINT}:0") == "conflict"


# --- What needs a person ------------------------------------------------------------


def test_attention_lists_stuck_dropped_and_conflicting_spends(sync, clock):
    sync.apply(mempool(T0, ASSIGN))
    sync.apply(mempool(T1, SWEEP))
    assert sync.attention() == []
    clock.advance(seconds=STUCK_AFTER_S + 1)
    assert [(a.reason, str(a.outpoint)) for a in sync.attention()] == [("stuck", T0), ("stuck", T1)]
    sync.apply(dropped(T1, SWEEP))
    sync.apply(confirmed(T0, THIEF))
    assert sync.attention() == [
        # A conflict is a mined spend: its time is the block's, not a mempool sighting.
        Attention("conflict", Outpoint.parse(T0), Outpoint.parse(T0), THIEF, ASSIGN, None),
        Attention("dropped", Outpoint.parse(T1), Outpoint.parse(T1), SWEEP, None, START),
    ]


def test_a_confirmed_or_young_spend_needs_nobody(sync, clock):
    sync.apply(confirmed(T0, ASSIGN))
    sync.apply(mempool(T1, SWEEP))
    clock.advance(seconds=STUCK_AFTER_S)  # not more than the limit
    assert sync.attention() == []
    assert [a.reason for a in sync.attention(stuck_after_s=60)] == ["stuck"]


def test_states_of_outputs_that_are_not_tickets_are_left_out(store, sync):
    sync.apply(mempool(T0, ASSIGN))
    # A chain state for an output the store has no ticket for (written by hand).
    store.update(
        "INSERT DATA { GRAPH <https://campus-tickets.example/chain/state> { "
        f"<https://campus-tickets.example/output/{'cc' * 32}:0> "
        '<https://campus-tickets.example/ns#chainStatus> "dropped" ; '
        f'<https://campus-tickets.example/ns#spendingTxid> "{SWEEP}" }} }}'
    )
    assert sync.attention() == []


@pytest.mark.parametrize(
    ("events", "status"),
    [
        ([], "unseen"),
        ([mempool(T0, ASSIGN)], "pending"),
        ([mempool(T0, ASSIGN), dropped(T0, ASSIGN)], "dropped"),
        ([mempool(T0, ASSIGN), confirmed(T0, ASSIGN)], "confirmed"),
        ([mempool(T0, BUMP)], "replaced"),
        ([confirmed(T0, THIEF)], "conflict"),
        ([confirmed(T0, ASSIGN), reorged(T0, ASSIGN)], "unseen"),
    ],
)
def test_move_status_follows_the_latest_move(sync, events, status):
    sync.apply_all(events)
    assert sync.move_status(f"{MINT}:0") == status


def test_a_ticket_that_has_not_moved_has_no_move_status(sync):
    assert sync.move_status(f"{MINT}:1") is None
    assert sync.move_status(f"{'99' * 32}:0") is None


# --- Random event orders against a model -------------------------------------------


@dataclass
class Model:
    """What the chain state of one output should be after a sequence of events."""

    state: dict[str, tuple] = field(default_factory=dict)

    def apply(self, event: Event) -> None:
        now = self.state.get(event.outpoint)
        status = now[0] if now else None
        if event.kind == "mempool" and status != "confirmed":
            self.state[event.outpoint] = ("pending", event.spending_txid, None)
        elif event.kind == "dropped" and now == ("pending", event.spending_txid, None):
            self.state[event.outpoint] = ("dropped", event.spending_txid, None)
        elif event.kind == "confirmed":
            self.state[event.outpoint] = ("confirmed", event.spending_txid, event.block_hash)
        elif event.kind == "reorged" and now == (
            "confirmed",
            event.spending_txid,
            event.block_hash,
        ):
            del self.state[event.outpoint]


def random_events(rng: random.Random, n: int) -> list[Event]:
    events = []
    for _ in range(n):
        outpoint = rng.choice([T0, T1])
        # T0: its recorded move, a fee bump of it, or a thief's double spend. T1 (no
        # move recorded): spends outside the club. A club move transaction never
        # spends an unrecorded ticket output.
        txid = rng.choice([ASSIGN, BUMP, THIEF] if outpoint == T0 else [SWEEP, THIEF])
        block = rng.choice([BLOCK_A, BLOCK_B])
        kind = rng.choice(["mempool", "mempool", "dropped", "confirmed", "reorged"])
        events.append(
            Event(kind, outpoint, txid, 1010 if block == BLOCK_A else 1011, block)
            if kind in ("confirmed", "reorged")
            else Event(kind, outpoint, txid)
        )
    return events


def snapshot(sync: UtxoSync) -> dict[str, tuple]:
    return {
        str(s.outpoint): (
            s.status,
            s.spending_txid,
            s.block_hash if s.status == "confirmed" else None,
        )
        for s in sync.states()
    }


def external_spends(store: TicketStore) -> set[tuple[str, str]]:
    """(outpoint, txid) of every output the store says was spent outside the club."""
    rows = store.select(
        "PREFIX prov: <http://www.w3.org/ns/prov#> "
        "PREFIX ct: <https://campus-tickets.example/ns#> "
        "SELECT ?out ?txid WHERE { GRAPH ?g { ?out prov:wasInvalidatedBy ?act . "
        "?act a ct:ExternalSpend ; ct:txid ?txid } }"
    )
    return {(row["out"].rsplit("/", 1)[1], row["txid"]) for row in rows}


@pytest.mark.parametrize("seed", range(25))
def test_any_order_of_events_ends_in_the_model_state(store, clock, seed):
    rng = random.Random(seed)
    sync = UtxoSync(store, clock=clock)
    model = Model()
    for event in random_events(rng, 30):
        sync.apply(event)
        model.apply(event)
        assert snapshot(sync) == model.state, event
        # An external spend is recorded exactly for a confirmed spend of the unassigned
        # output. T0 has a recorded move: its spends are that move or a conflict.
        expected = {
            (outpoint, txid)
            for outpoint, (status, txid, _block) in model.state.items()
            if status == "confirmed" and outpoint == T1
        }
        assert external_spends(store) == expected, event


@pytest.mark.parametrize("seed", range(10))
def test_every_event_applied_twice_changes_nothing_more(store, clock, seed):
    rng = random.Random(1000 + seed)
    once = TicketStore()
    log = ProvenanceLog(once)
    log.record_mint(MINT, range(3), organizer=ORG, event=event_iri("bahar"), block_height=1000)
    log.record_move("assignment", ASSIGN, mint_outpoint=T0, spent=T0, vout=0, holder_pubkey=ALICE)
    single, double = UtxoSync(once, clock=clock), UtxoSync(store, clock=clock)
    for event in random_events(rng, 25):
        single.apply(event)
        double.apply(event)
        double.apply(event)  # a consumer that crashed before moving its cursor
        assert snapshot(double) == snapshot(single), event
        assert external_spends(store) == external_spends(once), event
