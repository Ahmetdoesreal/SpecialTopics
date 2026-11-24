"""DATA-03: transactions and one writer at a time per store."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import pytest
from campus_tickets_data import (
    CheckInLog,
    ProvenanceLog,
    TicketOutputRepository,
    TicketStore,
    UtxoSync,
)
from campus_tickets_data.provenance import OutputAlreadySpentError
from campus_tickets_model import load_example
from campus_tickets_model.iri import event_iri, tx_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
MINT, ASSIGN, SWEEP = "aa" * 32, "bb" * 32, "dd" * 32
ALICE = "02" + "11" * 32
G = "https://campus-tickets.example/test/g"


def triples(store: TicketStore, graph: str = G) -> set[tuple]:
    rows = store.select(f"SELECT ?s ?p ?o WHERE {{ GRAPH <{graph}> {{ ?s ?p ?o }} }}")
    return {(row["s"], row["p"], row["o"]) for row in rows}


def insert(value: str) -> str:
    return f'INSERT DATA {{ GRAPH <{G}> {{ <{G}> <{G}#p> "{value}" }} }}'


@pytest.fixture
def store() -> TicketStore:
    return TicketStore()


@pytest.fixture
def minted(store) -> TicketStore:
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=EVENT, block_height=1000)
    log.record_move(
        "assignment", ASSIGN, mint_outpoint=f"{MINT}:0", spent=f"{MINT}:0", vout=0,
        holder_pubkey=ALICE,
    )  # fmt: skip
    return store


# --- Transactions --------------------------------------------------------------------


def test_writes_land_together_when_the_block_ends(store):
    with store.transaction() as transaction:
        transaction.update(insert("a"))
        transaction.update(insert("b"))
        assert triples(store) == set()  # reads see the store as it was
    assert {o for _, _, o in triples(store)} == {"a", "b"}


def test_later_writes_see_earlier_ones_in_the_same_transaction(store):
    store.update(insert("old"))
    with store.transaction() as transaction:
        transaction.update(f'DELETE DATA {{ GRAPH <{G}> {{ <{G}> <{G}#p> "old" }} }}')
        transaction.update(
            f'INSERT {{ GRAPH <{G}> {{ <{G}> <{G}#p> "empty" }} }} '
            f"WHERE {{ FILTER NOT EXISTS {{ GRAPH <{G}> {{ ?s ?p ?o }} }} }}"
        )
    assert {o for _, _, o in triples(store)} == {"empty"}


def test_nothing_is_written_when_the_block_raises(store):
    store.update(insert("kept"))
    with pytest.raises(RuntimeError), store.transaction() as transaction:
        transaction.drop(G)
        transaction.update(insert("lost"))
        raise RuntimeError("caller changed its mind")
    assert {o for _, _, o in triples(store)} == {"kept"}


def test_nothing_is_written_when_one_write_is_broken(store):
    store.update(insert("kept"))
    with pytest.raises(SyntaxError), store.transaction() as transaction:
        transaction.drop(G)
        transaction.update("INSERT DATA { broken")
    assert {o for _, _, o in triples(store)} == {"kept"}


def test_an_empty_transaction_writes_nothing(store):
    with store.transaction() as transaction:
        transaction.update("   ")
    assert len(store) == 0 and transaction.operations == []


def test_put_many_stores_all_records_or_none(store):
    event = load_example("event-spring-fest-2027")
    ticket = load_example("ticket-assigned")
    assert store.put_many([event, ticket]) == [event["id"], ticket["id"]]
    store.delete(event["id"])
    with pytest.raises(ValueError):
        store.put_many([event, {"id": "not an iri"}])
    assert event["id"] not in store and ticket["id"] in store


def test_transaction_writes_check_their_iris(store):
    with pytest.raises(ValueError), store.transaction() as transaction:
        transaction.drop("https://campus-tickets.example/a> } ; DROP ALL ; INSERT DATA { <x")
    assert len(store) == 0


# --- One writer at a time ----------------------------------------------------------------


def test_the_write_lock_is_reentrant_and_shared_by_writers(store):
    assert ProvenanceLog(store)._lock is store.write_lock
    assert UtxoSync(store)._lock is store.write_lock
    with store.write_lock, store.transaction() as transaction:
        transaction.update(insert("a"))
        store.update(insert("b"))  # same thread: no deadlock
    assert len(triples(store)) == 2


def test_other_writers_wait_for_an_open_transaction(store):
    order: list[str] = []
    started = threading.Event()

    def other_writer():
        started.wait()
        store.update(insert("other"))
        order.append("other")

    thread = threading.Thread(target=other_writer)
    thread.start()
    with store.transaction() as transaction:
        started.set()
        time.sleep(0.2)
        transaction.update(insert("first"))
        order.append("transaction")
    thread.join(5)
    assert order == ["transaction", "other"]


def test_two_logs_cannot_both_spend_one_output(minted):
    """Each racing thread uses its own ProvenanceLog, as separate services would."""
    barrier = threading.Barrier(8)

    def spend(n: int):
        log = ProvenanceLog(minted)
        barrier.wait()
        try:
            return log.record_move(
                "transfer", f"{n:02x}" * 32, mint_outpoint=f"{MINT}:0", spent=f"{ASSIGN}:0",
                vout=0, holder_pubkey="03" + f"{n:02x}" * 32,
            )  # fmt: skip
        except OutputAlreadySpentError:
            return "refused"

    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(spend, range(1, 9)))
    assert results.count(True) == 1 and results.count("refused") == 7
    history = ProvenanceLog(minted).history(f"{MINT}:0")
    assert [entry.kind for entry in history] == ["mint", "assignment", "transfer"]


def test_racing_check_ins_from_separate_logs_accept_one(minted):
    barrier = threading.Barrier(6)

    def scan(gate: int):
        log = CheckInLog(minted)
        barrier.wait()
        from datetime import UTC, datetime

        at = datetime(2027, 5, 14, 18, gate, tzinfo=UTC)
        return log.record(f"{MINT}:0", gate_id=f"gate-{gate}", at=at).accepted

    with ThreadPoolExecutor(6) as pool:
        assert sorted(pool.map(scan, range(6))) == [False] * 5 + [True]


# --- Chain sync writes ----------------------------------------------------------------------


@dataclass(frozen=True)
class Event:
    kind: str
    outpoint: str
    spending_txid: str
    block_height: int | None = 1010
    block_hash: str | None = "ee" * 32


def count_updates(store, monkeypatch) -> list[str]:
    sent: list[str] = []
    real = store.oxigraph.update

    class Spy:
        def __getattr__(self, name):
            return getattr(store.oxigraph_real, name)

        def update(self, text):
            sent.append(text)
            real(text)

    store.oxigraph_real = store._store
    monkeypatch.setattr(store, "_store", Spy())
    return sent


def test_an_external_spend_and_its_chain_state_are_one_update(minted, monkeypatch):
    sync = UtxoSync(minted)
    sent = count_updates(minted, monkeypatch)
    assert sync.apply(Event("confirmed", f"{MINT}:1", SWEEP)).action == "external_spend"
    assert len(sent) == 1
    assert minted.has_graph(str(tx_iri(SWEEP))) and sync.state(f"{MINT}:1").status == "confirmed"


def test_a_reorg_is_one_update_and_drops_the_spend_when_nothing_is_left(minted, monkeypatch):
    sync = UtxoSync(minted)
    sync.apply(Event("confirmed", f"{MINT}:1", SWEEP))
    sync.apply(Event("confirmed", f"{MINT}:2", SWEEP))
    sent = count_updates(minted, monkeypatch)
    sync.apply(Event("reorged", f"{MINT}:1", SWEEP))
    assert len(sent) == 1
    outputs = TicketOutputRepository(minted)
    assert outputs.spent_by(f"{MINT}:1") is None and outputs.spent_by(f"{MINT}:2") == SWEEP
    sync.apply(Event("reorged", f"{MINT}:2", SWEEP))
    assert len(sent) == 2
    assert not minted.has_graph(str(tx_iri(SWEEP)))
    assert sync.state(f"{MINT}:1") is None and sync.state(f"{MINT}:2") is None


def test_a_failed_reorg_write_changes_nothing(minted, monkeypatch):
    sync = UtxoSync(minted)
    sync.apply(Event("confirmed", f"{MINT}:1", SWEEP))
    before = minted.select("SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }")

    class Broken:
        def __getattr__(self, name):
            return getattr(real, name)

        def update(self, text):
            raise OSError("disk full")

    real = minted._store
    monkeypatch.setattr(minted, "_store", Broken())
    with pytest.raises(OSError):
        sync.apply(Event("reorged", f"{MINT}:1", SWEEP))
    monkeypatch.setattr(minted, "_store", real)
    after = minted.select("SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }")
    key = lambda row: tuple(row.values())  # noqa: E731
    assert sorted(after, key=key) == sorted(before, key=key)
