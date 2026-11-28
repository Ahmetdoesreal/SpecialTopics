"""Follow the club wallet's own transactions until they are final (CHAIN-06).

``SpendWatcher`` (CHAIN-12) follows ticket outputs; this follows transactions the
club wallet sent (mints, assignments, fee bumps) through ``gettransaction``, and
reports each change of state once:

- ``seen``: in the mempool (the first poll that finds it there);
- ``confirmed``: in a block (``block_height``, ``confirmations``);
- ``final``: ``required`` confirmations reached; the transaction is no longer followed;
- ``reorged``: a confirmed transaction lost its block and is unconfirmed again;
- ``stuck``: still unconfirmed ``stuck_after`` blocks after it was first seen
  (reported once per wait; a fee bump is the usual answer, see ``rbf.py``);
- ``replaced``: another transaction spending the same coins took its place
  (``replaced_by`` when the wallet knows which: its own ``bumpfee``);
- ``conflicted``: a conflicting transaction was mined (negative confirmations);
- ``dropped``: unconfirmed, not in the mempool and not replaced (evicted or
  expired); the coins are free again once the wallet abandons it.

``snapshot()``/``restore()`` keep the state as plain JSON, like the spend watcher.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Protocol

from campus_tickets_chain.rpc import RpcError

DEFAULT_REQUIRED = 1  # confirmations; signet tickets need no more
DEFAULT_STUCK_AFTER = 3  # blocks unconfirmed before a transaction counts as stuck
RPC_INVALID_ADDRESS_OR_KEY = -5  # "Invalid or non-wallet transaction id", "not in mempool"

EVENT_KINDS = (
    "seen",
    "confirmed",
    "final",
    "reorged",
    "stuck",
    "replaced",
    "conflicted",
    "dropped",
)


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


@dataclass(frozen=True)
class TxEvent:
    kind: str
    txid: str
    label: str | None = None
    confirmations: int = 0
    block_height: int | None = None
    block_hash: str | None = None
    replaced_by: str | None = None
    waited_blocks: int | None = None
    fee_rate: Decimal | None = None  # sat/vB, while in the mempool


@dataclass
class _Tracked:
    txid: str
    label: str | None
    first_seen_tip: int
    state: str = "unknown"  # unknown, mempool, confirmed, replaced, conflicted, dropped
    confirmations: int = 0
    block_height: int | None = None
    stuck_reported: bool = False


def _mempool_entry(rpc: Rpc, txid: str) -> dict[str, Any] | None:
    try:
        return rpc.call("getmempoolentry", txid)
    except RpcError as error:
        if error.code == RPC_INVALID_ADDRESS_OR_KEY:
            return None
        raise


def fee_rate_of(entry: dict[str, Any]) -> Decimal:
    """sat/vB of a ``getmempoolentry`` result, from its base fee and vsize."""
    fee_btc = Decimal(str(entry["fees"]["base"]))
    return (fee_btc * Decimal(100_000_000) / Decimal(entry["vsize"])).quantize(Decimal("0.001"))


class ConfirmationTracker:
    def __init__(
        self,
        wallet: Rpc,
        *,
        required: int = DEFAULT_REQUIRED,
        stuck_after: int = DEFAULT_STUCK_AFTER,
    ) -> None:
        if required < 1:
            raise ValueError("required must be at least 1")
        if stuck_after < 1:
            raise ValueError("stuck_after must be at least 1")
        self.wallet = wallet
        self.required = required
        self.stuck_after = stuck_after
        self._lock = threading.Lock()
        self._tracked: dict[str, _Tracked] = {}

    # --- What is followed ------------------------------------------------------------

    def track(self, txid: str, *, label: str | None = None) -> None:
        """Follow a wallet transaction (again, if it was followed before)."""
        txid = txid.lower()
        tip = self.wallet.call("getblockcount")
        with self._lock:
            if txid not in self._tracked:
                self._tracked[txid] = _Tracked(txid, label, tip)

    def untrack(self, txid: str) -> None:
        with self._lock:
            self._tracked.pop(txid.lower(), None)

    def tracked(self) -> list[str]:
        with self._lock:
            return sorted(self._tracked)

    def state(self, txid: str) -> str | None:
        with self._lock:
            entry = self._tracked.get(txid.lower())
            return entry.state if entry else None

    # --- Polling ---------------------------------------------------------------------

    def poll(self) -> list[TxEvent]:
        """Check every followed transaction once; the events of what changed."""
        tip = self.wallet.call("getblockcount")
        with self._lock:
            followed = list(self._tracked.values())
        events: list[TxEvent] = []
        for entry in followed:
            events.extend(self._check(entry, tip))
        with self._lock:
            for event in events:
                if event.kind in ("final", "replaced", "conflicted"):
                    self._tracked.pop(event.txid, None)
        return events

    def _event(self, entry: _Tracked, kind: str, **fields: Any) -> TxEvent:
        return TxEvent(kind, entry.txid, entry.label, **fields)

    def _check(self, entry: _Tracked, tip: int) -> list[TxEvent]:
        tx = self.wallet.call("gettransaction", entry.txid)
        confirmations = int(tx.get("confirmations", 0))
        events: list[TxEvent] = []

        if confirmations > 0:
            height = tx.get("blockheight")
            if entry.state != "confirmed":
                entry.state = "confirmed"
                entry.stuck_reported = False
                events.append(
                    self._event(
                        entry,
                        "confirmed",
                        confirmations=confirmations,
                        block_height=height,
                        block_hash=tx.get("blockhash"),
                    )
                )
            entry.confirmations = confirmations
            entry.block_height = height
            if confirmations >= self.required:
                events.append(
                    self._event(
                        entry,
                        "final",
                        confirmations=confirmations,
                        block_height=height,
                        block_hash=tx.get("blockhash"),
                    )
                )
            return events

        if entry.state == "confirmed":  # it had a block and lost it
            events.append(self._event(entry, "reorged", block_height=entry.block_height))
            entry.state = "unknown"
            entry.first_seen_tip = tip
            entry.block_height = None

        if confirmations < 0:
            entry.state = "conflicted"
            conflicts = tx.get("walletconflicts") or []
            events.append(
                self._event(
                    entry,
                    "conflicted",
                    confirmations=confirmations,
                    replaced_by=conflicts[0] if len(conflicts) == 1 else None,
                )
            )
            return events

        replaced_by = tx.get("replaced_by_txid")
        mempool = _mempool_entry(self.wallet, entry.txid)
        if mempool is None and replaced_by is None:
            # Not in our mempool: a wallet conflict now in the mempool replaced it.
            replaced_by = next(
                (c for c in tx.get("walletconflicts") or [] if _mempool_entry(self.wallet, c)),
                None,
            )
        if replaced_by is not None and mempool is None:
            entry.state = "replaced"
            events.append(self._event(entry, "replaced", replaced_by=replaced_by))
            return events

        if mempool is None:
            if entry.state != "dropped":
                entry.state = "dropped"
                events.append(self._event(entry, "dropped"))
            return events

        rate = fee_rate_of(mempool)
        if entry.state != "mempool":
            if entry.state == "dropped":  # back in the mempool (rebroadcast)
                entry.first_seen_tip = tip
                entry.stuck_reported = False
            entry.state = "mempool"
            events.append(self._event(entry, "seen", fee_rate=rate))
        waited = tip - entry.first_seen_tip
        if waited >= self.stuck_after and not entry.stuck_reported:
            entry.stuck_reported = True
            events.append(self._event(entry, "stuck", waited_blocks=waited, fee_rate=rate))
        return events

    # --- Persistence -----------------------------------------------------------------

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "required": self.required,
                "stuck_after": self.stuck_after,
                "tracked": [
                    {
                        "txid": e.txid,
                        "label": e.label,
                        "first_seen_tip": e.first_seen_tip,
                        "state": e.state,
                        "confirmations": e.confirmations,
                        "block_height": e.block_height,
                        "stuck_reported": e.stuck_reported,
                    }
                    for e in sorted(self._tracked.values(), key=lambda e: e.txid)
                ],
            }

    @classmethod
    def restore(cls, wallet: Rpc, snapshot: dict[str, Any]) -> ConfirmationTracker:
        tracker = cls(wallet, required=snapshot["required"], stuck_after=snapshot["stuck_after"])
        for row in snapshot["tracked"]:
            tracker._tracked[row["txid"]] = _Tracked(
                txid=row["txid"],
                label=row["label"],
                first_seen_tip=int(row["first_seen_tip"]),
                state=row["state"],
                confirmations=int(row["confirmations"]),
                block_height=row["block_height"],
                stuck_reported=bool(row["stuck_reported"]),
            )
        return tracker
