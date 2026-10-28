"""CHAIN-12 (offline): block scanning order, RBF, reorg bookkeeping and the run loop."""

from __future__ import annotations

import threading

import pytest
from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.watch import SpendWatcher

TICKET = OutPoint("aa" * 32, 0)
OTHER = OutPoint("bb" * 32, 1)


def block_hash(height, branch="main"):
    return f"{branch}-{height}"


class FakeNode:
    """A chain of blocks keyed by height; each block may spend some outpoints."""

    def __init__(self, tip=100):
        self.blocks = {h: {"hash": block_hash(h), "spends": []} for h in range(tip + 1)}
        self.mempool = {}  # outpoint -> spending txid
        self.orphans = set()
        self.calls = []

    def add_block(self, spends=(), branch="main"):
        height = max(self.blocks) + 1
        self.blocks[height] = {"hash": block_hash(height, branch), "spends": list(spends)}
        return self.blocks[height]["hash"]

    def reorg(self, from_height, branch):
        for height in [h for h in self.blocks if h >= from_height]:
            self.orphans.add(self.blocks.pop(height)["hash"])
        self.add_block(branch=branch)

    def call(self, method, *params):
        self.calls.append(method)
        if method == "getblockcount":
            return max(self.blocks)
        if method == "getblockhash":
            return self.blocks[params[0]]["hash"]
        if method == "getblockheader":
            return {"confirmations": -1 if params[0] in self.orphans else 1}
        if method == "getblock":
            height = next(h for h, b in self.blocks.items() if b["hash"] == params[0])
            txs = [{"txid": "cb" * 32, "vin": [{"coinbase": "00"}]}]
            for outpoint, txid in self.blocks[height]["spends"]:
                txs.append({"txid": txid, "vin": [{"txid": outpoint.txid, "vout": outpoint.vout}]})
            previous = self.blocks[height - 1]["hash"] if height - 1 in self.blocks else None
            return {"tx": txs, "previousblockhash": previous}
        if method == "gettxspendingprevout":
            found = []
            for entry in params[0]:
                op = OutPoint(entry["txid"], entry["vout"])
                row = dict(entry)
                if op in self.mempool:
                    row["spendingtxid"] = self.mempool[op]
                found.append(row)
            return found
        raise AssertionError(method)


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


def test_rbf_replacement_is_reported_and_a_dropped_spend_forgotten():
    node = FakeNode()
    watcher = SpendWatcher(node, [TICKET, OTHER])
    node.mempool[TICKET] = "11" * 32
    assert [e.spending_txid for e in watcher.poll()] == ["11" * 32]
    node.mempool[TICKET] = "22" * 32  # fee bump replaced it
    assert [(e.kind, e.spending_txid) for e in watcher.poll()] == [("mempool", "22" * 32)]
    del node.mempool[TICKET]  # evicted
    assert watcher.poll() == []
    node.mempool[TICKET] = "22" * 32  # rebroadcast: worth reporting again
    assert len(watcher.poll()) == 1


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
