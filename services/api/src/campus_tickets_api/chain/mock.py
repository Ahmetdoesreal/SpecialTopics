"""Deterministic in-memory chain for tests and the v1 demo (no bitcoind)."""

from __future__ import annotations

import hashlib
import threading
from dataclasses import dataclass, field

from campus_tickets_api.chain.client import ChainError, MintedOutputs, Reissued


def _txid(*parts: str) -> str:
    return hashlib.sha256("\x1f".join(parts).encode()).hexdigest()


@dataclass
class MockChain:
    """Pretends to broadcast: txids are hashes of the inputs, outputs are tracked.

    ``fail_mint`` / ``fail_assign`` make the next calls raise ``ChainError`` so
    the API's failure paths can be exercised.
    """

    height: int = 200_000
    fail_mint: bool = False
    fail_assign: bool = False
    unspent: dict[str, dict] = field(default_factory=dict)
    spent: set[str] = field(default_factory=set)
    fail_lookup: bool = False
    transactions: list[str] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def tip_height(self) -> int:
        return self.height

    def mint(self, event_id: str, count: int) -> MintedOutputs:
        if count < 1:
            raise ChainError("a mint needs at least one output")
        if self.fail_mint:
            raise ChainError("mock mint failure")
        with self._lock:
            txid = _txid("mint", event_id, str(len(self.transactions)))
            minted = MintedOutputs(txid, count)
            for outpoint in minted.outpoints():
                self.unspent[outpoint] = {"script": "p2wpkh-club"}
            self.transactions.append(txid)
            return minted

    def wait_confirmed(self, txid: str) -> None:
        if txid not in self.transactions:
            raise ChainError(f"unknown transaction {txid}")

    def assign(self, outpoint: str, holder_pubkey: str, lock_height: int) -> str:
        if self.fail_assign:
            raise ChainError("mock assign failure")
        with self._lock:
            if outpoint not in self.unspent:
                raise ChainError(f"{outpoint} is not an unspent ticket output")
            del self.unspent[outpoint]
            self.spent.add(outpoint)
            txid = _txid("assign", outpoint, holder_pubkey, str(lock_height))
            new = f"{txid}:0"
            self.unspent[new] = {"holder": holder_pubkey, "lock_height": lock_height}
            self.transactions.append(txid)
            return new

    def is_unspent(self, outpoint: str) -> bool:
        """Outputs this mock spent are spent; anything else (seeded tickets) is unspent."""
        if self.fail_lookup:
            raise ChainError("mock lookup failure", code="unavailable")
        with self._lock:
            return outpoint not in self.spent

    def reissue(
        self, voided_outpoint: str, holder_pubkey: str | None, lock_height: int | None
    ) -> Reissued:
        with self._lock:
            if voided_outpoint not in self.unspent:
                raise ChainError(f"{voided_outpoint} is spent or unknown", code="output_spent")
            txid = _txid("reissue", voided_outpoint, str(len(self.transactions)))
            self.unspent[f"{txid}:0"] = {"script": "p2wpkh-club"}
            self.transactions.append(txid)
            return Reissued(txid, 0, voided_outpoint)
