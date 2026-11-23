"""CHAIN-13 (offline): numbered events, the journal, resuming and late follows."""

from __future__ import annotations

import json
import threading

import pytest
from campus_tickets_chain.events import ChainEvent, ChainEventFeed, CursorTooOld, EventJournal
from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.watch import SpendWatcher
from fake_node import FakeNode

TICKET = OutPoint("aa" * 32, 0)
OTHER = OutPoint("bb" * 32, 1)
LATE = OutPoint("cc" * 32, 0)


def kinds(events):
    return [(e.seq, e.kind, str(e.outpoint), e.spending_txid) for e in events]


def test_snapshot_and_restore_continue_without_repeating(tmp_path):
    node = FakeNode(tip=100)
    watcher = SpendWatcher(node, [TICKET, OTHER])
    node.add_block(spends=[(TICKET, "11" * 32)])
    node.mempool[OTHER] = "22" * 32
    assert len(watcher.poll()) == 2
    snapshot = json.loads(json.dumps(watcher.snapshot()))  # survives JSON
    again = SpendWatcher.restore(node, snapshot)
    assert again.watched == watcher.watched and again.next_height == 102
    assert again.confirmed_spend(TICKET) == watcher.confirmed_spend(TICKET)
    assert again.poll() == []  # neither spend reported twice
    node.reorg(from_height=101, branch="fork")  # while it was "stopped"
    assert [e.kind for e in again.poll()] == ["reorged"]


def test_rescan_finds_spends_in_blocks_already_scanned():
    node = FakeNode(tip=100)
    watcher = SpendWatcher(node, [TICKET])
    node.add_block()
    node.add_block(spends=[(LATE, "33" * 32)])
    watcher.poll()
    (found,) = watcher.rescan([LATE], from_height=102)
    assert (found.kind, found.spending_txid, found.block_height) == ("confirmed", "33" * 32, 102)
    assert watcher.confirmed_spend(LATE) == found and LATE in watcher.watched
    assert watcher.rescan([LATE], 0) == []  # already known
    node.calls.clear()
    assert watcher.rescan([OTHER], from_height=200) == []
    assert "getblock" not in node.calls  # nothing scanned from there on


def test_events_are_numbered_and_read_after_a_cursor():
    node = FakeNode()
    feed = ChainEventFeed(node, outpoints=[TICKET, OTHER])
    node.mempool[TICKET] = "11" * 32
    first = feed.poll()
    node.add_block(spends=[(TICKET, "11" * 32), (OTHER, "22" * 32)])
    second = feed.poll()
    assert kinds(first + second) == [
        (1, "mempool", str(TICKET), "11" * 32),
        (2, "confirmed", str(TICKET), "11" * 32),
        (3, "confirmed", str(OTHER), "22" * 32),
    ]
    assert feed.read(0) == first + second
    assert feed.read(1, limit=1) == second[:1]
    assert feed.read(3) == [] and feed.last_seq == 3
    with pytest.raises(ValueError, match="ahead"):
        feed.read(9)


def test_event_json_round_trip():
    event = ChainEvent(4, "confirmed", TICKET, "11" * 32, 7, "h")
    assert ChainEvent.from_json(json.loads(json.dumps(event.to_json()))) == event
    with pytest.raises(ValueError, match="unknown"):
        ChainEvent.from_json({**event.to_json(), "kind": "burned"})


def test_a_restarted_feed_resumes_from_the_journal(tmp_path):
    path = tmp_path / "chain-events.jsonl"
    node = FakeNode(tip=100)
    feed = ChainEventFeed(node, EventJournal(path), outpoints=[TICKET, OTHER])
    assert not feed.resumed
    node.add_block(spends=[(TICKET, "11" * 32)])
    feed.poll()
    del feed  # "crash"

    node.add_block(spends=[(OTHER, "22" * 32)])  # happened while it was down
    again = ChainEventFeed(node, EventJournal(path))
    assert again.resumed and again.last_seq == 1
    assert kinds(again.poll()) == [(2, "confirmed", str(OTHER), "22" * 32)]
    assert [e.seq for e in again.read(0)] == [1, 2]
    assert again.poll() == []
    lines = path.read_text().splitlines()
    assert sum("state" in json.loads(line) for line in lines) == 3  # start + 2 polls


def test_an_idle_poll_writes_nothing(tmp_path):
    path = tmp_path / "chain-events.jsonl"
    feed = ChainEventFeed(FakeNode(), EventJournal(path), outpoints=[TICKET])
    size = path.stat().st_size
    feed.poll()
    feed.poll()
    assert path.stat().st_size == size


def test_a_torn_batch_is_dropped_and_found_again(tmp_path):
    path = tmp_path / "chain-events.jsonl"
    node = FakeNode(tip=100)
    feed = ChainEventFeed(node, EventJournal(path), outpoints=[TICKET])
    good = path.read_bytes()
    node.add_block(spends=[(TICKET, "11" * 32)])
    feed.poll()
    whole = path.read_bytes()
    path.write_bytes(whole[: len(good) + (len(whole) - len(good)) // 2])  # crash mid-write

    journal = EventJournal(path)
    # the whole event line and the torn state line after it
    assert journal.last_seq == 0 and journal.dropped_lines == 2
    assert path.read_bytes() == good
    again = ChainEventFeed(node, journal)
    assert kinds(again.poll()) == [(1, "confirmed", str(TICKET), "11" * 32)]


def test_events_without_a_closing_state_line_are_not_handed_out(tmp_path):
    path = tmp_path / "chain-events.jsonl"
    ChainEventFeed(FakeNode(), EventJournal(path), outpoints=[TICKET])
    stray = ChainEvent(1, "mempool", TICKET, "11" * 32).to_json()
    with path.open("a") as handle:
        handle.write(json.dumps(stray) + "\n")
    journal = EventJournal(path)
    assert journal.read(0) == [] and journal.dropped_lines == 1


def test_follow_reports_a_late_output_spent_before_it_was_followed():
    node = FakeNode(tip=100)
    feed = ChainEventFeed(node, outpoints=[TICKET])
    node.add_block(spends=[(TICKET, "11" * 32)])  # a move creates LATE …
    node.add_block(spends=[(LATE, "33" * 32)])  # … which is spent a block later
    feed.poll()  # the feed scanned both blocks before anyone asked about LATE
    found = feed.follow([LATE])
    assert kinds(found) == [(2, "confirmed", str(LATE), "33" * 32)]
    assert found[0].block_height == 102
    assert feed.watcher.watched == {LATE}  # TICKET is no longer wanted
    node.calls.clear()
    assert feed.follow([LATE]) == []
    assert "getblock" not in node.calls


def test_follow_only_searches_blocks_since_the_previous_follow():
    node = FakeNode(tip=100)
    feed = ChainEventFeed(node, outpoints=[TICKET])
    node.add_block()
    node.add_block()
    feed.poll()
    feed.follow([TICKET])
    node.add_block(spends=[(LATE, "33" * 32)])
    feed.poll()
    node.calls.clear()
    assert len(feed.follow([TICKET, LATE])) == 1
    assert node.calls.count("getblock") == 1  # only block 103


def test_compaction_keeps_unread_events_and_refuses_old_cursors(tmp_path):
    path = tmp_path / "chain-events.jsonl"
    node = FakeNode()
    feed = ChainEventFeed(node, EventJournal(path), outpoints=[TICKET, OTHER])
    node.mempool[TICKET] = "11" * 32
    node.mempool[OTHER] = "22" * 32
    feed.poll()
    assert feed.journal.compact(1) == 1
    with pytest.raises(CursorTooOld):
        feed.read(0)
    assert [e.seq for e in feed.read(1)] == [2]
    reopened = EventJournal(path)
    assert (reopened.first_seq, reopened.last_seq) == (2, 2)
    assert [e.seq for e in reopened.read(1)] == [2]
    with pytest.raises(CursorTooOld):
        reopened.read(0)


def test_wait_wakes_up_when_events_arrive():
    node = FakeNode()
    feed = ChainEventFeed(node, outpoints=[TICKET])
    assert feed.wait(0, timeout=0.01) == []
    got = []
    reader = threading.Thread(target=lambda: got.extend(feed.wait(0, timeout=5)))
    reader.start()
    node.mempool[TICKET] = "11" * 32
    feed.poll()
    reader.join(5)
    assert [e.seq for e in got] == [1]


def test_run_polls_until_stopped_and_reports_node_errors():
    node = FakeNode()
    feed = ChainEventFeed(node, outpoints=[TICKET])
    stop = threading.Event()
    errors, rounds = [], []
    original = node.call

    def flaky(method, *params):
        if method == "gettxspendingprevout" and not rounds:
            rounds.append(1)
            raise OSError("node restarting")
        return original(method, *params)

    node.call = flaky
    node.mempool[TICKET] = "11" * 32

    def sleep(_):
        if feed.last_seq:
            stop.set()

    feed.run(stop=stop, sleep=sleep, on_error=errors.append)
    assert len(errors) == 1 and feed.last_seq == 1


def test_follow_accepts_the_stores_outpoints():
    """The store sync passes ``campus_tickets_model.iri.Outpoint``, not the chain's type."""

    class StoreOutpoint:
        def __init__(self, txid, vout):
            self.txid, self.vout = txid, vout

    feed = ChainEventFeed(FakeNode(), outpoints=[TICKET])
    feed.follow([StoreOutpoint("CC" * 32, 0), str(OTHER)])
    assert feed.watcher.watched == {LATE, OTHER}
