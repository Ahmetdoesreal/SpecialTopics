"""Watch ticket outputs for spends by polling bitcoind (CHAIN-12).

A ticket moves when its current output is spent: by the club (assignment), by
holder + club (transfer) or, after the lock height, by the holder alone. The
watcher reports each spend of a watched outpoint as it is seen:

- ``mempool``: the spending transaction is in the node's mempool
  (``gettxspendingprevout``); reported again if it is replaced (RBF);
- ``confirmed``: the spend is in a block on the active chain;
- ``reorged``: a block holding a confirmed spend left the active chain. The
  outpoint goes back to "unconfirmed" and may be reported again.

Blocks are scanned in order from ``start_height`` (default: the tip when the
watcher was created), so a spend is never missed between two polls. Polling
needs no extra dependencies; a ZMQ ``hashblock``/``rawtx`` subscriber can call
``poll()`` on each notification to cut the delay.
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
    kind: str  # "mempool", "confirmed" or "reorged"
    outpoint: OutPoint
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None


def _outpoint(value: OutPoint | str) -> OutPoint:
    return value if isinstance(value, OutPoint) else OutPoint.parse(value)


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
            for tx in block["tx"]:
                for vin in tx["vin"]:
                    if "txid" not in vin:  # coinbase
                        continue
                    outpoint = OutPoint(vin["txid"], vin["vout"])
                    if outpoint in self._watched and outpoint not in self._confirmed:
                        spend = SpendEvent("confirmed", outpoint, tx["txid"], height, block_hash)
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
                self._mempool.pop(outpoint, None)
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
