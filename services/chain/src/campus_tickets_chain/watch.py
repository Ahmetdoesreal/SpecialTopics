"""Watch ticket outputs for spends by polling bitcoind (CHAIN-12).

A ticket moves when its current output is spent: by the club (assignment), by
holder + club (transfer) or, after the lock height, by the holder alone. The
watcher reports each spend of a watched outpoint as it is seen:

- ``mempool``: the spending transaction is in the node's mempool
  (``gettxspendingprevout``); reported again if it is replaced (RBF);
- ``dropped`` (DATA-06): a spend reported as ``mempool`` left the mempool
  without being confirmed (evicted, expired, or conflicted out by a spend
  the node did not keep). If it was in fact mined between the block scan and
  the mempool check, the next poll reports it ``confirmed``;
- ``confirmed``: the spend is in a block on the active chain;
- ``reorged``: a block holding a confirmed spend left the active chain. The
  outpoint goes back to "unconfirmed" and may be reported again.

Blocks are scanned in order from ``start_height`` (default: the tip when the
watcher was created), so a spend is never missed between two polls. Polling
needs no extra dependencies; a ZMQ ``hashblock``/``rawtx`` subscriber can call
``poll()`` on each notification to cut the delay.

``snapshot()`` returns the watcher's whole state as plain JSON data and
``SpendWatcher.restore`` rebuilds it, so a restarted watcher continues from the
last scanned block without reporting a spend twice (CHAIN-13). ``rescan``
looks for spends of newly watched outputs in blocks already scanned.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any, Protocol

from campus_tickets_chain.psbt import OutPoint

REORG_MEMORY = 144  # blocks remembered for reorg detection (~1 day)


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


@dataclass(frozen=True)
class SpendEvent:
    kind: str  # "mempool", "dropped", "confirmed" or "reorged"
    outpoint: OutPoint
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None


def _outpoint(value: Any) -> OutPoint:
    """An ``OutPoint`` from one, from "txid:vout", or from anything with ``txid``
    and ``vout`` (such as the store's ``campus_tickets_model.iri.Outpoint``)."""
    if isinstance(value, OutPoint):
        return value
    if isinstance(value, str):
        return OutPoint.parse(value)
    return OutPoint(str(value.txid).lower(), int(value.vout))


class SpendWatcher:
    def __init__(
        self,
        rpc: Rpc,
        outpoints: Iterable[OutPoint | str] = (),
        *,
        start_height: int | None = None,
    ) -> None:
        self.rpc = rpc
        self._lock = threading.Lock()
        self._watched: set[OutPoint] = {_outpoint(o) for o in outpoints}
        self._confirmed: dict[OutPoint, SpendEvent] = {}
        self._mempool: dict[OutPoint, str] = {}
        self._blocks: list[tuple[int, str]] = []  # scanned (height, hash), newest last
        tip = rpc.call("getblockcount")
        self._next_height = tip + 1 if start_height is None else start_height
        if self._next_height < 0:
            raise ValueError("start_height must not be negative")

    # --- What is watched ---------------------------------------------------------

    def watch(self, outpoint: OutPoint | str) -> None:
        with self._lock:
            self._watched.add(_outpoint(outpoint))

    def unwatch(self, outpoint: OutPoint | str) -> None:
        op = _outpoint(outpoint)
        with self._lock:
            self._watched.discard(op)
            self._confirmed.pop(op, None)
            self._mempool.pop(op, None)

    @property
    def watched(self) -> set[OutPoint]:
        return set(self._watched)

    def confirmed_spend(self, outpoint: OutPoint | str) -> SpendEvent | None:
        return self._confirmed.get(_outpoint(outpoint))

    @property
    def next_height(self) -> int:
        """The next block height ``poll`` will scan."""
        return self._next_height

    # --- Saving and restoring (CHAIN-13) -------------------------------------------

    def snapshot(self) -> dict[str, Any]:
        """The watcher's state as JSON-ready data, for ``restore``."""
        with self._lock:
            return {
                "next_height": self._next_height,
                "blocks": [[height, block_hash] for height, block_hash in self._blocks],
                "watched": sorted(str(o) for o in self._watched),
                "confirmed": [
                    [str(o), e.spending_txid, e.block_height, e.block_hash]
                    for o, e in sorted(self._confirmed.items(), key=lambda item: str(item[0]))
                ],
                "mempool": {str(o): txid for o, txid in sorted(self._mempool.items(), key=str)},
            }

    @classmethod
    def restore(cls, rpc: Rpc, snapshot: dict[str, Any]) -> SpendWatcher:
        """A watcher that continues where the one that made ``snapshot`` stopped.

        A reorg that happened while it was stopped is reported by the first poll,
        as long as the fork is within the remembered blocks.
        """
        watcher = cls(rpc, snapshot["watched"], start_height=snapshot["next_height"])
        watcher._blocks = [(int(h), str(b)) for h, b in snapshot["blocks"]]
        watcher._confirmed = {
            OutPoint.parse(o): SpendEvent("confirmed", OutPoint.parse(o), txid, height, block)
            for o, txid, height, block in snapshot["confirmed"]
        }
        watcher._mempool = {OutPoint.parse(o): txid for o, txid in snapshot["mempool"].items()}
        return watcher

    def rescan(self, outpoints: Iterable[OutPoint | str], from_height: int) -> list[SpendEvent]:
        """Watch ``outpoints`` and report their spends in already scanned blocks from
        ``from_height`` on (only blocks still remembered for reorgs are searched).

        Use it when an output becomes worth watching after the blocks that may
        spend it were scanned, as with a move's new output learned late.
        """
        ops = {_outpoint(o) for o in outpoints}
        with self._lock:
            self._watched |= ops
            wanted = ops - set(self._confirmed)
            events = []
            for height, block_hash in list(self._blocks):
                if height < from_height or not wanted:
                    continue
                for spend in self._spends_in(self.rpc.call("getblock", block_hash, 2), wanted):
                    spend = SpendEvent("confirmed", spend[0], spend[1], height, block_hash)
                    self._confirmed[spend.outpoint] = spend
                    self._mempool.pop(spend.outpoint, None)
                    wanted.discard(spend.outpoint)
                    events.append(spend)
            return events

    @staticmethod
    def _spends_in(block: dict[str, Any], wanted: set[OutPoint]) -> list[tuple[OutPoint, str]]:
        found = []
        for tx in block["tx"]:
            for vin in tx["vin"]:
                if "txid" not in vin:  # coinbase
                    continue
                outpoint = OutPoint(vin["txid"], vin["vout"])
                if outpoint in wanted:
                    found.append((outpoint, tx["txid"]))
        return found

    # --- Polling -----------------------------------------------------------------

    def poll(self) -> list[SpendEvent]:
        """Check for reorgs, scan new blocks, then the mempool. Returns new events."""
        with self._lock:
            events = self._undo_reorg()
            events += self._scan_blocks()
            events += self._scan_mempool()
            return events

    def _undo_reorg(self) -> list[SpendEvent]:
        events = []
        while self._blocks:
            height, block_hash = self._blocks[-1]
            header = self.rpc.call("getblockheader", block_hash)
            if header["confirmations"] >= 0:  # -1: no longer on the active chain
                break
            self._blocks.pop()
            self._next_height = height
            for outpoint, spend in list(self._confirmed.items()):
                if spend.block_hash == block_hash:
                    del self._confirmed[outpoint]
                    events.append(
                        SpendEvent("reorged", outpoint, spend.spending_txid, height, block_hash)
                    )
        return events

    def _scan_blocks(self) -> list[SpendEvent]:
        events = []
        tip = self.rpc.call("getblockcount")
        while self._next_height <= tip:
            height = self._next_height
            block_hash = self.rpc.call("getblockhash", height)
            block = self.rpc.call("getblock", block_hash, 2)
            if self._blocks and block["previousblockhash"] != self._blocks[-1][1]:
                # The chain changed between our calls; the next poll unwinds it.
                break
            wanted = self._watched - set(self._confirmed)
            for outpoint, txid in self._spends_in(block, wanted):
                spend = SpendEvent("confirmed", outpoint, txid, height, block_hash)
                self._confirmed[outpoint] = spend
                self._mempool.pop(outpoint, None)
                events.append(spend)
            self._blocks.append((height, block_hash))
            del self._blocks[:-REORG_MEMORY]
            self._next_height = height + 1
        return events

    def _scan_mempool(self) -> list[SpendEvent]:
        pending = sorted(self._watched - set(self._confirmed), key=str)
        if not pending:
            return []
        found = self.rpc.call(
            "gettxspendingprevout", [{"txid": o.txid, "vout": o.vout} for o in pending]
        )
        events = []
        for entry in found:
            outpoint = OutPoint(entry["txid"], entry["vout"])
            spender = entry.get("spendingtxid")
            if spender is None:
                gone = self._mempool.pop(outpoint, None)
                if gone is not None:
                    events.append(SpendEvent("dropped", outpoint, gone))
            elif self._mempool.get(outpoint) != spender:
                self._mempool[outpoint] = spender
                events.append(SpendEvent("mempool", outpoint, spender))
        return events

    def run(
        self,
        on_event: Callable[[SpendEvent], None],
        *,
        interval_s: float = 10,
        stop: threading.Event | None = None,
        sleep: Callable[[float], Any] | None = None,
        on_error: Callable[[Exception], None] | None = None,
    ) -> None:
        """Poll until ``stop`` is set, handing each event to ``on_event``.

        Node errors (restart, timeout) go to ``on_error`` and polling continues.
        """
        stop = stop or threading.Event()
        sleep = sleep or stop.wait  # wakes up as soon as stop is set
        while not stop.is_set():
            try:
                for event in self.poll():
                    on_event(event)
            except (OSError, RuntimeError) as exc:
                if on_error is None:
                    raise
                on_error(exc)
            sleep(interval_s)
