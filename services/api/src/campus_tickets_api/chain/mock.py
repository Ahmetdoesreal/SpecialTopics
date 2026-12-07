"""Deterministic in-memory chain for tests and the v1 demo (no bitcoind)."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import threading
from dataclasses import dataclass, field

from campus_tickets_chain.psbt import PsbtError, Tx
from coincurve import PrivateKey

from campus_tickets_api.chain.client import (
    RECENT_BLOCKS,
    BlockSummary,
    ChainError,
    ChainTip,
    MintedOutputs,
    NetworkStatus,
    PendingMove,
    Reissued,
    TransferPsbt,
)

_MOCK_PSBT = "mock-transfer-psbt"
# The mock's club key: a fixed test key, so wallets can build real ticket scripts
# against the mock (WALLET-14). Never a key that guards real coins.
MOCK_CLUB_PUBKEY = (
    PrivateKey(hashlib.sha256(b"campus-tickets mock club key").digest())
    .public_key.format(compressed=True)
    .hex()
)


def _txid(*parts: str) -> str:
    return hashlib.sha256("\x1f".join(parts).encode()).hexdigest()


@dataclass
class MockChain:
    """Pretends to broadcast: txids are hashes of the inputs, outputs are tracked.

    ``fail_mint`` / ``fail_assign`` make the next calls raise ``ChainError`` so
    the API's failure paths can be exercised.

    ``unknown_broadcasts`` (API-06): that many assignment sends, first ones and
    resumed ones alike, get no answer (``broadcast_unknown``). With
    ``lost_sends_land`` the node got them anyway, as happens when only the
    answer is lost; without it the move never left.
    """

    height: int = 200_000
    club_pubkey: str = MOCK_CLUB_PUBKEY
    fail_broadcast: bool = False
    fail_mint: bool = False
    fail_assign: bool = False
    unspent: dict[str, dict] = field(default_factory=dict)
    spent: set[str] = field(default_factory=set)
    fail_lookup: bool = False
    unknown_broadcasts: int = 0
    lost_sends_land: bool = False
    transactions: list[str] = field(default_factory=list)
    locked_psbts: set[str] = field(default_factory=set)  # transfers built, not broadcast
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def tip_height(self) -> int:
        return self.height

    def network_status(self) -> NetworkStatus:
        """A stand-in network: one node, no peers; recent blocks are made up from the height."""
        blocks = tuple(
            BlockSummary(height, _txid("block", str(height)), 1_700_000_000 + height * 600, 1)
            for height in range(self.height, max(self.height - RECENT_BLOCKS, -1), -1)
        )
        tip = ChainTip(self.height, blocks[0].hash, 0, "active")
        return NetworkStatus(
            "mock", "mock", self.height, blocks[0].hash, 0, 0, blocks, chain_tips=(tip,)
        )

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
            txid = _txid("assign", outpoint, holder_pubkey, str(lock_height))
            raw = json.dumps({"outpoint": outpoint, "holder": holder_pubkey, "lock": lock_height})
            return self._send_move(PendingMove(txid, raw, f"{txid}:0"))

    def _send_move(self, pending: PendingMove) -> str:
        """Apply a move (lock held), or lose the answer to it."""
        body = json.loads(pending.raw)
        if self.unknown_broadcasts > 0:
            self.unknown_broadcasts -= 1
            if self.lost_sends_land:
                self._apply_move(pending, body)
            raise ChainError(
                "mock: no answer from the node", code="broadcast_unknown", pending=pending
            )
        return self._apply_move(pending, body)

    def _apply_move(self, pending: PendingMove, body: dict) -> str:
        if pending.txid in self.transactions:
            return pending.outpoint  # already sent: the same transaction again
        if body["outpoint"] not in self.unspent:
            raise ChainError(f"{body['outpoint']} is spent", code="move_refused")
        del self.unspent[body["outpoint"]]
        self.spent.add(body["outpoint"])
        self.unspent[pending.outpoint] = {"holder": body["holder"], "lock_height": body["lock"]}
        self.transactions.append(pending.txid)
        return pending.outpoint

    def resume_move(self, pending: PendingMove) -> str:
        with self._lock:
            return self._send_move(pending)

    def is_unspent(self, outpoint: str) -> bool:
        """Outputs this mock spent are spent; anything else (seeded tickets) is unspent."""
        if self.fail_lookup:
            raise ChainError("mock lookup failure", code="unavailable")
        with self._lock:
            return outpoint not in self.spent

    # --- transfers (API-08) ---------------------------------------------------------
    # The mock PSBT is base64 JSON naming the move; the "holder signature" is the
    # holder's key under "signed_by" (sign_as_holder). Real checks: CHAIN-08.

    @staticmethod
    def _encode(body: dict) -> str:
        return base64.b64encode(json.dumps(body, sort_keys=True).encode()).decode()

    @staticmethod
    def _decode(psbt: str) -> dict:
        try:
            body = json.loads(base64.b64decode(psbt, validate=True))
        except (binascii.Error, ValueError, TypeError):
            raise ChainError("not a valid PSBT", code="invalid_psbt") from None
        if not isinstance(body, dict) or body.get("type") != _MOCK_PSBT:
            raise ChainError("not a valid PSBT", code="invalid_psbt")
        return body

    @staticmethod
    def sign_as_holder(psbt: str, holder_pubkey: str) -> str:
        """What a wallet does in the mock world: add the holder's signature."""
        body = MockChain._decode(psbt)
        return MockChain._encode({**body, "signed_by": holder_pubkey})

    def build_transfer(
        self, outpoint: str, holder_pubkey: str, lock_height: int, to_pubkey: str
    ) -> TransferPsbt:
        with self._lock:
            if outpoint in self.spent:
                raise ChainError(f"{outpoint} is spent", code="output_spent")
            txid = _txid("transfer", outpoint, to_pubkey, str(lock_height))
            body = {
                "type": _MOCK_PSBT,
                "outpoint": outpoint,
                "holder": holder_pubkey,
                "to": to_pubkey,
                "lock_height": lock_height,
                "txid": txid,
            }
            self.locked_psbts.add(txid)
            return TransferPsbt(self._encode(body), txid)

    def complete_transfer(
        self,
        psbt: str,
        outpoint: str,
        holder_pubkey: str,
        lock_height: int,
        to_pubkey: str,
        *,
        broadcast: bool = True,
    ) -> str:
        body = self._decode(psbt)
        expected = (outpoint, holder_pubkey, to_pubkey, lock_height)
        if (body.get("outpoint"), body.get("holder"), body.get("to"), body.get("lock_height")) != (
            expected
        ):
            raise ChainError("the PSBT is not this transfer", code="not_this_move")
        if "signed_by" not in body:
            raise ChainError("the holder has not signed", code="holder_signature_missing")
        if body["signed_by"] != holder_pubkey:
            raise ChainError("the holder's signature does not verify", code="bad_holder_signature")
        if self.fail_assign:
            raise ChainError("mock broadcast failure")
        with self._lock:
            if outpoint in self.spent:
                raise ChainError(f"{outpoint} is spent", code="rejected")
            txid = body["txid"]
            if broadcast:
                self.unspent.pop(outpoint, None)
                self.spent.add(outpoint)
                self.unspent[f"{txid}:0"] = {"holder": to_pubkey, "lock_height": lock_height}
                self.transactions.append(txid)
                self.locked_psbts.discard(txid)
            return f"{txid}:0"

    def release_transfer(self, psbt: str) -> None:
        with self._lock:
            self.locked_psbts.discard(self._decode(psbt)["txid"])

    def broadcast(self, tx_hex: str) -> str:
        """Parses the transaction and spends its inputs; the API checks the rest."""
        if self.fail_broadcast:
            raise ChainError("mock broadcast failure")
        try:
            tx = Tx.parse(bytes.fromhex(tx_hex))
        except (ValueError, PsbtError) as exc:
            raise ChainError(f"not a transaction: {exc}", code="tx_refused") from None
        with self._lock:
            spends = [f"{txin.prevout.txid}:{txin.prevout.vout}" for txin in tx.inputs]
            for outpoint in spends:
                if outpoint in self.spent:
                    raise ChainError(f"{outpoint} is already spent", code="output_spent")
            for outpoint in spends:
                self.unspent.pop(outpoint, None)
                self.spent.add(outpoint)
            self.transactions.append(tx.txid)
            return tx.txid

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
