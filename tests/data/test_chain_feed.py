"""CHAIN-13: the store sync reads the chain service's numbered events from its cursor."""

from __future__ import annotations

from dataclasses import dataclass

import pytest
from campus_tickets_data import TicketStore, UtxoSync
from campus_tickets_data.provenance import ProvenanceLog
from campus_tickets_model.iri import Outpoint, event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, ASSIGN, TRANSFER = "aa" * 32, "bb" * 32, "cc" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32


@dataclass(frozen=True)
class Event:
    seq: int
    kind: str
    outpoint: str
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None


class FakeFeed:
    """Numbered events; ``follow`` may turn up spends found in older blocks."""

    def __init__(self, events=(), on_follow=None):
        self.events = list(events)
        self.followed: list[set[str]] = []
        self.on_follow = on_follow or (lambda outpoints: [])
        self.reads: list[int] = []

    def read(self, after_seq=0, limit=None):
        self.reads.append(after_seq)
        later = [e for e in self.events if e.seq > after_seq]
        return later if limit is None else later[:limit]

    def follow(self, outpoints):
        wanted = {str(o) for o in outpoints}
        self.followed.append(wanted)
        found = self.on_follow(wanted)
        self.events += found
        return found


def quads(store):
    rows = store.select("SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }")
    return {tuple(row.values()) for row in rows}


@pytest.fixture
def store() -> TicketStore:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=event_iri("bahar"), block_height=1000)
    log.record_move(
        "assignment",
        ASSIGN,
        mint_outpoint=f"{MINT}:0",
        spent=f"{MINT}:0",
        vout=0,
        holder_pubkey=ALICE,
    )
    return store


def test_events_are_applied_once_and_the_cursor_survives_a_restart(store):
    feed = FakeFeed(
        [
            Event(1, "mempool", f"{MINT}:0", ASSIGN),
            Event(2, "confirmed", f"{MINT}:0", ASSIGN, 1010, "b1"),
        ]
    )
    sync = UtxoSync(store)
    assert sync.cursor() == 0
    assert [r.action for r in sync.consume(feed)] == ["pending", "confirmed"]
    assert sync.cursor() == 2
    assert feed.followed[-1] == {f"{MINT}:1", f"{MINT}:2", f"{ASSIGN}:0"}

    restarted = UtxoSync(store)  # a new process on the same store
    assert restarted.consume(feed) == []
    assert feed.reads[-1] == 2
    feed.events.append(Event(3, "confirmed", f"{MINT}:1", "dd" * 32, 1011, "b2"))
    assert [r.action for r in restarted.consume(feed)] == ["external_spend"]
    assert restarted.cursor() == 3


def test_reads_in_batches(store):
    feed = FakeFeed([Event(n, "mempool", f"{MINT}:{n % 3}", f"{n:02x}" * 32) for n in range(1, 6)])
    sync = UtxoSync(store)
    assert len(sync.consume(feed, limit=2)) == 2 and sync.cursor() == 2
    assert len(sync.consume(feed, limit=2)) == 2 and sync.cursor() == 4
    assert len(sync.consume(feed, limit=2)) == 1 and sync.cursor() == 5


def test_a_repeated_event_after_a_crash_changes_nothing(store):
    """A crash after applying an event but before moving the cursor repeats it."""
    events = [
        Event(1, "confirmed", f"{MINT}:0", ASSIGN, 1010, "b1"),
        Event(2, "confirmed", f"{MINT}:1", "dd" * 32, 1011, "b2"),
    ]
    sync = UtxoSync(store)
    sync.consume(FakeFeed(events))
    before = quads(store)
    sync._set_cursor(0)  # as if the cursor write had been lost
    sync.consume(FakeFeed(events))
    assert quads(store) == before


def test_a_new_output_spent_before_it_was_followed_is_applied_in_the_same_call(store):
    ProvenanceLog(store).record_move(
        "transfer",
        TRANSFER,
        mint_outpoint=f"{MINT}:0",
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=BOB,
    )

    def found_in_old_blocks(wanted):
        if f"{ASSIGN}:0" in wanted and not any(e.seq == 2 for e in feed.events):
            return [Event(2, "confirmed", f"{ASSIGN}:0", TRANSFER, 1010, "b1")]
        return []

    feed = FakeFeed([Event(1, "confirmed", f"{MINT}:0", ASSIGN, 1010, "b1")], found_in_old_blocks)
    sync = UtxoSync(store)
    results = sync.consume(feed)
    assert [(r.action, r.current) for r in results] == [
        ("confirmed", Outpoint(TRANSFER, 0)),
        ("confirmed", Outpoint(TRANSFER, 0)),
    ]
    assert sync.cursor() == 2
    assert f"{TRANSFER}:0" in feed.followed[-1]
