"""DATA-05: chain spend events keep the store's ticket outputs current."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime

import pytest
from campus_tickets_data import TicketOutputRepository, TicketStore, UtxoSync
from campus_tickets_data.provenance import ConflictingTransactionError, ProvenanceLog
from campus_tickets_data.utxo_sync import CHAIN_STATE_GRAPH, ChainState
from campus_tickets_model.iri import Outpoint, event_iri, tx_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, ASSIGN, TRANSFER, SWEEP, OTHER = ("aa" * 32, "bb" * 32, "cc" * 32, "dd" * 32, "ee" * 32)
ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
BLOCK = "00" * 31 + "01"
SEEN = datetime(2027, 5, 14, 18, 0, tzinfo=UTC)  # the sync's clock: pending spends are seen now


@dataclass(frozen=True)
class Event:
    kind: str
    outpoint: str
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None


def confirmed(outpoint, txid, height=1010, block=BLOCK):
    return Event("confirmed", outpoint, txid, height, block)


@pytest.fixture
def store() -> TicketStore:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=EVENT, block_height=1000)
    # Ticket 0 is assigned to Alice (recorded by the API before broadcast).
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
def sync(store) -> UtxoSync:
    return UtxoSync(store, clock=SEEN.timestamp)


def test_everything_unconfirmed_is_watched(sync):
    assert [str(o) for o in sync.watch_list()] == [
        f"{MINT}:0",  # spent by the recorded assignment, not confirmed yet
        f"{MINT}:1",
        f"{MINT}:2",
        f"{ASSIGN}:0",  # Alice's output
    ]


def test_mempool_then_confirmation_of_a_recorded_move(sync):
    pending = sync.apply(Event("mempool", f"{MINT}:0", ASSIGN))
    assert pending.action == "pending"
    assert pending.ticket == Outpoint(MINT, 0)
    assert pending.current == Outpoint(ASSIGN, 0)
    assert sync.state(f"{MINT}:0") == ChainState(Outpoint(MINT, 0), "pending", ASSIGN, seen_at=SEEN)

    done = sync.apply(confirmed(f"{MINT}:0", ASSIGN))
    assert done.action == "confirmed"
    assert done.current == Outpoint(ASSIGN, 0)
    assert sync.state(f"{MINT}:0") == ChainState(
        Outpoint(MINT, 0), "confirmed", ASSIGN, 1010, BLOCK
    )
    # The confirmed old output is no longer watched; the new one is.
    assert Outpoint(MINT, 0) not in sync.watch_list()
    assert Outpoint(ASSIGN, 0) in sync.watch_list()


def test_a_replaced_mempool_spend_is_reported(sync):
    sync.apply(Event("mempool", f"{MINT}:1", OTHER))
    replaced = sync.apply(Event("mempool", f"{MINT}:1", SWEEP))
    assert replaced.action == "replaced"
    assert sync.state(f"{MINT}:1").spending_txid == SWEEP


def test_an_unrecorded_confirmed_spend_marks_the_output_spent_externally(store, sync):
    # Alice sweeps her output herself (holder-only path after the lock).
    result = sync.apply(confirmed(f"{ASSIGN}:0", SWEEP, 1300))
    assert result.action == "external_spend"
    assert result.ticket == Outpoint(MINT, 0)
    assert result.current is None  # the ticket left the system
    outputs = TicketOutputRepository(store)
    assert outputs.spent_by(f"{ASSIGN}:0") == SWEEP
    assert Outpoint(ASSIGN, 0) not in [r.outpoint for r in outputs.unspent()]
    graph = store.get_graph(str(tx_iri(SWEEP)))
    assert graph is not None and len(graph) > 0
    assert Outpoint(ASSIGN, 0) not in sync.watch_list()
    # A recorded move may not reuse the external spend's txid with other data.
    with pytest.raises(ConflictingTransactionError):
        ProvenanceLog(store).record_move(
            "transfer",
            SWEEP,
            mint_outpoint=f"{MINT}:0",
            spent=f"{ASSIGN}:0",
            vout=0,
            holder_pubkey=BOB,
        )


def test_one_transaction_spending_several_outputs(store, sync):
    first = sync.apply(confirmed(f"{MINT}:1", SWEEP))
    second = sync.apply(confirmed(f"{MINT}:2", SWEEP))
    assert first.action == second.action == "external_spend"
    outputs = TicketOutputRepository(store)
    assert outputs.spent_by(f"{MINT}:1") == outputs.spent_by(f"{MINT}:2") == SWEEP


def test_a_double_spend_against_the_record_is_a_conflict(store, sync):
    result = sync.apply(confirmed(f"{MINT}:0", OTHER))
    assert result.action == "conflict"
    assert TicketOutputRepository(store).spent_by(f"{MINT}:0") == ASSIGN  # record untouched
    assert sync.state(f"{MINT}:0").spending_txid == OTHER
    assert not store.has_graph(str(tx_iri(OTHER)))


def test_a_reorg_undoes_a_confirmation(sync):
    sync.apply(confirmed(f"{MINT}:0", ASSIGN))
    result = sync.apply(Event("reorged", f"{MINT}:0", ASSIGN, 1010, BLOCK))
    assert result.action == "reorged"
    assert sync.state(f"{MINT}:0") is None
    assert Outpoint(MINT, 0) in sync.watch_list()


def test_a_reorg_removes_an_external_spend(store, sync):
    sync.apply(confirmed(f"{MINT}:1", SWEEP))
    sync.apply(confirmed(f"{MINT}:2", SWEEP))
    sync.apply(Event("reorged", f"{MINT}:1", SWEEP, 1010, BLOCK))
    outputs = TicketOutputRepository(store)
    assert outputs.spent_by(f"{MINT}:1") is None
    assert outputs.spent_by(f"{MINT}:2") == SWEEP  # still spent: graph kept
    sync.apply(Event("reorged", f"{MINT}:2", SWEEP, 1010, BLOCK))
    assert not store.has_graph(str(tx_iri(SWEEP)))
    assert {Outpoint(MINT, 1), Outpoint(MINT, 2)} <= set(sync.watch_list())


def test_late_mempool_news_does_not_undo_a_confirmation(sync):
    sync.apply(confirmed(f"{MINT}:0", ASSIGN))
    assert sync.apply(Event("mempool", f"{MINT}:0", ASSIGN)).action == "ignored"
    assert sync.state(f"{MINT}:0").status == "confirmed"


def test_outputs_that_are_not_tickets_are_ignored(store, sync):
    before = len(store)
    result = sync.apply(confirmed(f"{OTHER}:5", SWEEP))
    assert result.action == "ignored"
    assert len(store) == before
    with pytest.raises(ValueError, match="unknown event kind"):
        sync.apply(Event("weird", f"{MINT}:1", SWEEP))


def test_chain_state_is_one_graph_and_provenance_is_not_rewritten(store, sync):
    assignment = store.get_graph(str(tx_iri(ASSIGN)))
    sync.apply(confirmed(f"{MINT}:0", ASSIGN))
    assert set(store.get_graph(str(tx_iri(ASSIGN)))) == set(assignment)
    assert store.has_graph(CHAIN_STATE_GRAPH)


class FakeWatcher:
    def __init__(self, events):
        self.events = list(events)
        self.watched = set()

    def poll(self):
        events, self.events = self.events, []
        return events

    def watch(self, outpoint):
        self.watched.add(str(outpoint))

    def unwatch(self, outpoint):
        self.watched.discard(str(outpoint))


def test_sync_once_follows_the_new_current_outputs(store, sync):
    watcher = FakeWatcher([confirmed(f"{MINT}:0", ASSIGN)])
    results = sync.sync_once(watcher)
    assert [r.action for r in results] == ["confirmed"]
    assert watcher.watched == {f"{MINT}:1", f"{MINT}:2", f"{ASSIGN}:0"}
    # A transfer recorded later is followed on the next sync.
    ProvenanceLog(store).record_move(
        "transfer",
        TRANSFER,
        mint_outpoint=f"{MINT}:0",
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=BOB,
    )
    watcher.events = [confirmed(f"{ASSIGN}:0", TRANSFER, 1020)]
    assert [r.current for r in sync.sync_once(watcher)] == [Outpoint(TRANSFER, 0)]
    assert watcher.watched == {f"{MINT}:1", f"{MINT}:2", f"{TRANSFER}:0"}


def test_confirmed_spends_stay_watched_until_they_are_deep(sync):
    sync.apply(confirmed(f"{MINT}:0", ASSIGN, height=1010))
    assert Outpoint(MINT, 0) not in sync.watch_list()  # no tip given: dropped at once
    assert Outpoint(MINT, 0) in sync.watch_list(tip_height=1010)
    assert Outpoint(MINT, 0) in sync.watch_list(tip_height=1015)  # 5 blocks deep
    assert Outpoint(MINT, 0) not in sync.watch_list(tip_height=1016)  # 6: deep enough
    assert Outpoint(MINT, 0) in sync.watch_list(tip_height=1020, reorg_depth=20)
