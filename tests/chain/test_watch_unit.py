"""CHAIN-12 (offline): block scanning order, RBF, reorg bookkeeping and the run loop."""

from __future__ import annotations

import threading

import pytest
from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.watch import SpendWatcher
from fake_node import FakeNode

TICKET = OutPoint("aa" * 32, 0)
OTHER = OutPoint("bb" * 32, 1)


def test_starts_at_the_tip_and_scans_each_block_once():
    node = FakeNode(tip=100)
    watcher = SpendWatcher(node, [TICKET])
    assert watcher.poll() == []
    assert "getblock" not in node.calls  # nothing new yet
    node.add_block()
    node.add_block(spends=[(TICKET, "11" * 32)])
    (event,) = watcher.poll()
    assert (event.kind, event.block_height, event.block_hash) == ("confirmed", 102, "main-102")
    node.calls.clear()
    assert watcher.poll() == []
    assert "getblock" not in node.calls


def test_rbf_replacement_is_reported_and_a_dropped_spend_too():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET, OTHER])
    node.mempool[TICKET] = "11" * 32
    assert [e.spending_txid for e in watcher.poll()] == ["11" * 32]
    node.mempool[TICKET] = "22" * 32  # fee bump replaced it
    assert [(e.kind, e.spending_txid) for e in watcher.poll()] == [("mempool", "22" * 32)]
    del node.mempool[TICKET]  # evicted (DATA-06: reported, so the store stops waiting for it)
    assert [(e.kind, e.spending_txid) for e in watcher.poll()] == [("dropped", "22" * 32)]
    assert watcher.poll() == []  # once
    node.mempool[TICKET] = "22" * 32  # rebroadcast: worth reporting again
    assert [e.kind for e in watcher.poll()] == ["mempool"]


def test_a_spend_mined_from_the_mempool_is_confirmed_not_dropped():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET])
    node.mempool[TICKET] = "11" * 32
    watcher.poll()
    del node.mempool[TICKET]
    node.add_block(spends=[(TICKET, "11" * 32)])
    assert [e.kind for e in watcher.poll()] == ["confirmed"]


def test_a_spend_never_seen_in_the_mempool_is_not_dropped():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET])
    assert watcher.poll() == []
    assert [e.kind for e in watcher.poll()] == []


def test_a_reorged_spend_back_in_the_mempool_can_be_dropped_later():
    node = FakeNode(tip=100)
    watcher = SpendWatcher(node, [TICKET])
    node.add_block(spends=[(TICKET, "11" * 32)])
    watcher.poll()
    node.reorg(from_height=101, branch="fork")
    node.mempool[TICKET] = "11" * 32  # the node puts the spend back in its mempool
    assert [e.kind for e in watcher.poll()] == ["reorged", "mempool"]
    del node.mempool[TICKET]
    assert [(e.kind, e.spending_txid) for e in watcher.poll()] == [("dropped", "11" * 32)]


def test_reorg_unwinds_to_the_fork_and_rescans():
    node = FakeNode(tip=100)
    watcher = SpendWatcher(node, [TICKET])
    node.add_block()
    node.add_block(spends=[(TICKET, "11" * 32)])
    watcher.poll()
    node.reorg(from_height=101, branch="fork")  # both blocks replaced by one empty block
    node.add_block(branch="fork", spends=[(TICKET, "33" * 32)])
    events = watcher.poll()
    assert [(e.kind, e.spending_txid, e.block_hash) for e in events] == [
        ("reorged", "11" * 32, "main-102"),
        ("confirmed", "33" * 32, "fork-102"),
    ]


def test_unwatch_forgets_everything():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET])
    node.add_block(spends=[(TICKET, "11" * 32)])
    watcher.poll()
    watcher.unwatch(TICKET)
    assert watcher.confirmed_spend(TICKET) is None and watcher.watched == set()
    node.calls.clear()
    watcher.poll()
    assert "gettxspendingprevout" not in node.calls  # nothing to ask about
    watcher.watch(str(OTHER))
    assert watcher.watched == {OTHER}


def test_negative_start_height_is_refused():
    with pytest.raises(ValueError):
        SpendWatcher(FakeNode(), start_height=-1)


def test_run_reports_node_errors_and_keeps_going():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET])
    stop = threading.Event()
    errors, events = [], []
    failing = [True]
    real_call = node.call

    def flaky(method, *params):
        if failing[0]:
            failing[0] = False
            raise OSError("node restarting")
        return real_call(method, *params)

    node.call = flaky
    node.mempool[TICKET] = "11" * 32

    def sleep(_):
        if events:
            stop.set()

    watcher.run(events.append, stop=stop, sleep=sleep, on_error=errors.append, interval_s=0)
    assert [str(e) for e in errors] == ["node restarting"]
    assert [e.kind for e in events] == ["mempool"]


def test_run_without_an_error_handler_raises():
    node = FakeNode()
    watcher = SpendWatcher(node)
    node.call = lambda *a: (_ for _ in ()).throw(OSError("down"))
    with pytest.raises(OSError):
        watcher.run(lambda e: None, sleep=lambda _: None)
