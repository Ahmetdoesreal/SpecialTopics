"""The real chain: services/chain against a bitcoind club wallet (API-05).

``BitcoindChain`` carries out the ``ChainClient`` operations with the club's
wallet on a regtest or signet node:

- ``mint``: one transaction, one P2WPKH(club) output per seat (CHAIN-04);
- ``wait_confirmed``: polls until the transaction has ``min_confirmations``;
- ``assign``: builds the move PSBT (CHAIN-07), the club wallet signs alone
  (its key controls the mint output), finalizes and broadcasts;
- ``reissue``: checks the lost ticket's output and mints one replacement (CHAIN-14);
- ``build_transfer`` / ``complete_transfer`` / ``release_transfer`` (API-08): the
  transfer PSBT for the holder to sign (CHAIN-07), then the club's co-signature,
  fee inputs, finalize and broadcast (CHAIN-08). The club key is read from the
  wallet's descriptors once (``ClubSigner.from_wallet``).

Every failure (RPC error, policy rejection, timeout) is a ``ChainError`` so the
routes answer 502 without knowing which layer failed.

Timeouts and retries (API-06): read-only calls (tip height, confirmations) are
repeated under ``retry`` when the node cannot be reached. Sending a signed
transaction is repeated too: the same transaction sent twice is one
transaction, and "already in the chain" counts as sent. A move whose send never
got an answer is ``ChainError(code="broadcast_unknown")`` carrying the signed
transaction; its inputs stay locked so no other move takes them, and
``resume_move`` sends it again later. The gate's ``is_unspent`` is not repeated:
the gate has its own short deadline.

``chain_from_env`` builds it from ``BITCOIND_RPC_URL`` (+ ``BITCOIND_RPC_USER`` /
``BITCOIND_RPC_PASSWORD`` or ``BITCOIND_RPC_COOKIE``), ``CLUB_WALLET`` (default
``club``) and ``CLUB_PUBKEY``; without ``BITCOIND_RPC_URL`` it is the ``MockChain``.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable, Mapping
from decimal import Decimal
from typing import Any

from campus_tickets_chain.club_signer import ClubSigner, SignerError
from campus_tickets_chain.cosign import CosignError, cosign_move
from campus_tickets_chain.mint import MintError, mint_tickets
from campus_tickets_chain.move import MoveError, TicketInput, build_move_psbt, release_move
from campus_tickets_chain.psbt import Psbt, PsbtError, Tx
from campus_tickets_chain.reissue import ReissueError, reissue_ticket
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT

from campus_tickets_api.chain.client import (
    RECENT_BLOCKS,
    BlockSummary,
    ChainClient,
    ChainError,
    ChainTip,
    MintedOutputs,
    NetworkStatus,
    PeerTip,
    PendingMove,
    Reissued,
    TransferPsbt,
    peer_name,
)
from campus_tickets_api.chain.mock import MockChain
from campus_tickets_api.retry import RetryPolicy

_FAILURES = (RpcError, MintError, MoveError, OSError)
# bitcoind's RPC_VERIFY_ALREADY_IN_CHAIN: the transaction is already confirmed.
ALREADY_IN_CHAIN = -27


def _unreachable(exc: Exception) -> bool:
    return isinstance(exc, OSError)


class BitcoindChain:
    def __init__(
        self,
        wallet: Any,
        club_pubkey: str,
        *,
        fee_rate_sat_vb: Decimal | int = 2,
        min_confirmations: int = 1,
        confirm_timeout_s: float = 3600,
        poll_interval_s: float = 5,
        sleep: Callable[[float], None] = time.sleep,
        monotonic: Callable[[], float] = time.monotonic,
        lookup: Any = None,
        signer: ClubSigner | None = None,
        retry: RetryPolicy | None = None,
        node_name: str = "club",
    ) -> None:
        self.wallet = wallet
        self.node_name = node_name
        # Gate lookups need a short timeout; the wallet client waits for funding/signing.
        self.lookup = lookup if lookup is not None else wallet
        self.club_pubkey = club_pubkey.lower()
        self.fee_rate_sat_vb = fee_rate_sat_vb
        self.min_confirmations = min_confirmations
        self.confirm_timeout_s = confirm_timeout_s
        self.poll_interval_s = poll_interval_s
        self._sleep = sleep
        self._monotonic = monotonic
        self._signer: ClubSigner | None = signer
        self.retry = retry if retry is not None else RetryPolicy(sleep=sleep, monotonic=monotonic)

    def _read(self, method: str, *params: Any) -> Any:
        """A read-only RPC, repeated while the node cannot be reached."""
        return self.retry.call(lambda: self.wallet.call(method, *params), retry_on=_unreachable)

    def _send_raw(self, tx_hex: str, txid: str) -> str:
        """``sendrawtransaction``, repeated while the node cannot be reached.

        Raises ``RpcError`` when the node refuses it, ``OSError`` when it never answered.
        """

        def once() -> str:
            try:
                return self.wallet.call("sendrawtransaction", tx_hex)
            except RpcError as exc:
                if exc.code == ALREADY_IN_CHAIN:
                    return txid
                raise

        return self.retry.call(once, retry_on=_unreachable)

    def _unlock_inputs(self, tx: Tx) -> None:
        locked = {(c["txid"], c["vout"]) for c in self.wallet.call("listlockunspent")}
        coins = [
            {"txid": i.prevout.txid, "vout": i.prevout.vout}
            for i in tx.inputs
            if (i.prevout.txid, i.prevout.vout) in locked
        ]
        if coins:
            self.wallet.call("lockunspent", True, coins)

    def _club_signer(self) -> ClubSigner:
        if self._signer is None:
            try:
                network = self.wallet.call("getblockchaininfo")["chain"]
                self._signer = ClubSigner.from_wallet(
                    self.wallet, self.club_pubkey, network=network
                )
            except (*_FAILURES, SignerError) as exc:
                raise ChainError(f"the club key is not available: {exc}") from exc
        return self._signer

    def _scripts(self, holder_pubkey: str, lock_height: int, to_pubkey: str):
        try:
            current = TicketScript.from_hex(holder_pubkey, self.club_pubkey, lock_height)
            new = TicketScript.from_hex(to_pubkey, self.club_pubkey, lock_height)
        except ValueError as exc:
            raise ChainError(
                f"cannot build the ticket scripts: {exc}", code="not_this_move"
            ) from exc
        return current, new

    def tip_height(self) -> int:
        try:
            return int(self._read("getblockcount"))
        except _FAILURES as exc:
            raise ChainError(f"cannot read the chain tip: {exc}") from exc

    def network_status(self) -> NetworkStatus:
        try:
            info = self._read("getblockchaininfo")
            height = int(info["blocks"])
            blocks = []
            for h in range(height, max(height - RECENT_BLOCKS, -1), -1):
                header = self._read("getblockheader", self._read("getblockhash", h))
                blocks.append(
                    BlockSummary(h, header["hash"], int(header["time"]), int(header["nTx"]))
                )
            return NetworkStatus(
                network=str(info["chain"]),
                node=self.node_name,
                height=height,
                tip=str(info["bestblockhash"]),
                peers=int(self._read("getconnectioncount")),
                mempool=int(self._read("getmempoolinfo")["size"]),
                blocks=tuple(blocks),
                peer_tips=self._peer_tips(),
                chain_tips=self._chain_tips(),
            )
        except (*_FAILURES, KeyError, ValueError) as exc:
            raise ChainError(f"cannot read the network status: {exc}") from exc

    def _peer_tips(self) -> tuple[PeerTip, ...]:
        """Each peer and the height it has synced with this node (API-16), by name."""
        tips = []
        for peer in self._read("getpeerinfo"):
            address = str(peer.get("addr", ""))
            ping = peer.get("pingtime")
            tips.append(
                PeerTip(
                    name=peer_name(str(peer.get("subver", "")), address),
                    address=address,
                    agent=str(peer.get("subver", "")),
                    height=int(peer.get("synced_blocks", -1)),
                    inbound=bool(peer.get("inbound", False)),
                    ping_ms=None if ping is None else round(float(ping) * 1000),
                )
            )
        return tuple(sorted(tips, key=lambda tip: tip.name))

    def _chain_tips(self) -> tuple[ChainTip, ...]:
        """Every branch tip the node knows (API-17): the active one first, then the
        others from the highest down. More than one means the network forked."""
        tips = [
            ChainTip(
                height=int(tip["height"]),
                hash=str(tip["hash"]),
                branch_length=int(tip.get("branchlen", 0)),
                status=str(tip.get("status", "unknown")),
            )
            for tip in self._read("getchaintips")
        ]
        return tuple(sorted(tips, key=lambda t: (t.status != "active", -t.height, t.hash)))

    def mint(self, event_id: str, count: int) -> MintedOutputs:
        try:
            result = mint_tickets(
                self.wallet, self.club_pubkey, count, fee_rate_sat_vb=self.fee_rate_sat_vb
            )
        except (*_FAILURES, ValueError) as exc:
            raise ChainError(f"mint for {event_id} failed: {exc}") from exc
        return MintedOutputs(result.txid, count)

    def confirmations(self, txid: str) -> int:
        try:
            return int(self._read("gettransaction", txid).get("confirmations", 0))
        except OSError as exc:
            raise ChainError(f"node unreachable: {exc}", code="unavailable") from exc
        except _FAILURES as exc:
            raise ChainError(f"cannot read transaction {txid}: {exc}") from exc

    def wait_confirmed(self, txid: str) -> None:
        deadline = self._monotonic() + self.confirm_timeout_s
        while True:
            confirmations = self.confirmations(txid)
            if confirmations < 0:
                raise ChainError(f"transaction {txid} conflicts with the chain")
            if confirmations >= self.min_confirmations:
                return
            if self._monotonic() >= deadline:
                raise ChainError(
                    f"transaction {txid} not confirmed in {self.confirm_timeout_s}s",
                    code="timeout",
                )
            self._sleep(self.poll_interval_s)

    def assign(self, outpoint: str, holder_pubkey: str, lock_height: int) -> str:
        ticket = TicketInput.mint_output(outpoint, self.club_pubkey, TICKET_OUTPUT_VALUE_SAT)
        try:
            move = build_move_psbt(
                self.wallet,
                ticket,
                holder_pubkey,
                self.club_pubkey,
                lock_height,
                fee_rate_sat_vb=self.fee_rate_sat_vb,
            )
        except (*_FAILURES, ValueError) as exc:
            raise ChainError(f"cannot build the assignment of {outpoint}: {exc}") from exc
        try:
            signed = self.wallet.call("walletprocesspsbt", move.base64)
            final = self.wallet.call("finalizepsbt", signed["psbt"])
            if not final.get("complete"):
                raise ChainError(f"the club wallet could not sign the assignment of {outpoint}")
            tx_hex = final["hex"]
            txid = Tx.parse(bytes.fromhex(tx_hex)).txid
        except (*_FAILURES, ChainError, PsbtError, ValueError) as exc:
            self._release(move)
            if isinstance(exc, ChainError):
                raise
            raise ChainError(f"assignment of {outpoint} failed: {exc}") from exc
        new_outpoint = f"{txid}:{move.new_outpoint_vout}"
        try:
            self._send_raw(tx_hex, txid)
        except OSError as exc:
            # Sent, maybe received: keep the inputs locked and hand the transaction back.
            raise ChainError(
                f"no answer to the assignment of {outpoint} ({exc}); send it again",
                code="broadcast_unknown",
                pending=PendingMove(txid, tx_hex, new_outpoint),
            ) from exc
        except RpcError as exc:
            self._release(move)
            raise ChainError(f"assignment of {outpoint} failed: {exc}") from exc
        return new_outpoint

    def _release(self, move: Any) -> None:
        try:
            release_move(self.wallet, move)
        except _FAILURES:
            pass

    def resume_move(self, pending: PendingMove) -> str:
        try:
            tx = Tx.parse(bytes.fromhex(pending.raw))
        except (ValueError, PsbtError) as exc:
            raise ChainError(f"not a transaction: {exc}", code="move_refused") from exc
        try:
            self._send_raw(pending.raw, pending.txid)
        except OSError as exc:
            raise ChainError(
                f"still no answer for {pending.txid}: {exc}",
                code="broadcast_unknown",
                pending=pending,
            ) from exc
        except RpcError as exc:
            try:
                self._unlock_inputs(tx)
            except _FAILURES:
                pass
            raise ChainError(
                f"the node refuses {pending.txid}: {exc}", code="move_refused"
            ) from exc
        return pending.outpoint

    def is_unspent(self, outpoint: str) -> bool:
        txid, _, vout = outpoint.partition(":")
        try:
            return self.lookup.call("gettxout", txid, int(vout), True) is not None
        except OSError as exc:  # includes socket timeouts
            raise ChainError(f"node unreachable: {exc}", code="unavailable") from exc
        except (RpcError, ValueError) as exc:
            raise ChainError(f"cannot look up {outpoint}: {exc}") from exc

    def build_transfer(
        self, outpoint: str, holder_pubkey: str, lock_height: int, to_pubkey: str
    ) -> TransferPsbt:
        current, _ = self._scripts(holder_pubkey, lock_height, to_pubkey)
        ticket = TicketInput.holder_output(outpoint, current, TICKET_OUTPUT_VALUE_SAT)
        try:
            move = build_move_psbt(
                self.wallet,
                ticket,
                to_pubkey,
                self.club_pubkey,
                lock_height,
                fee_rate_sat_vb=self.fee_rate_sat_vb,
            )
        except (*_FAILURES, ValueError) as exc:
            raise ChainError(f"cannot build the transfer of {outpoint}: {exc}") from exc
        return TransferPsbt(move.base64, move.txid)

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
        current, new = self._scripts(holder_pubkey, lock_height, to_pubkey)
        ticket = TicketInput.holder_output(outpoint, current, TICKET_OUTPUT_VALUE_SAT)
        try:
            result = cosign_move(
                self.wallet,
                psbt,
                ticket,
                new,
                self._club_signer(),
                current=current,
                broadcast=broadcast,
            )
        except CosignError as exc:
            raise ChainError(str(exc), code=exc.code) from exc
        except (*_FAILURES, ValueError) as exc:
            raise ChainError(f"transfer of {outpoint} failed: {exc}") from exc
        return result.ticket_outpoint

    def release_transfer(self, psbt: str) -> None:
        """Unlock the PSBT's inputs that the wallet locked when it was built."""
        try:
            parsed = Psbt.from_base64(psbt)
            locked = {(c["txid"], c["vout"]) for c in self.wallet.call("listlockunspent")}
            coins = [
                {"txid": i.prevout.txid, "vout": i.prevout.vout}
                for i in parsed.tx.inputs
                if (i.prevout.txid, i.prevout.vout) in locked
            ]
            if coins:
                self.wallet.call("lockunspent", True, coins)
        except (*_FAILURES, PsbtError) as exc:
            raise ChainError(f"cannot release the transfer's inputs: {exc}") from exc

    def broadcast(self, tx_hex: str) -> str:
        """``testmempoolaccept`` first, so a refusal names its reason (non-final, ...)."""
        try:
            verdict = self.wallet.call("testmempoolaccept", [tx_hex])[0]
            if not verdict.get("allowed"):
                reason = verdict.get("reject-reason", "rejected")
                code = (
                    "output_spent"
                    if reason in ("missing-inputs", "bad-txns-inputs-missingorspent")
                    or "conflict" in reason
                    else "tx_refused"
                )
                raise ChainError(f"the node refuses the transaction: {reason}", code=code)
            return self.wallet.call("sendrawtransaction", tx_hex)
        except RpcError as exc:
            raise ChainError(f"cannot broadcast: {exc}", code="tx_refused") from exc
        except OSError as exc:
            raise ChainError(f"node unreachable: {exc}", code="unavailable") from exc

    def reissue(
        self, voided_outpoint: str, holder_pubkey: str | None, lock_height: int | None
    ) -> Reissued:
        script_pubkey_hex = None
        if holder_pubkey is not None and lock_height is not None:
            try:
                script = TicketScript.from_hex(holder_pubkey, self.club_pubkey, lock_height)
            except ValueError as exc:
                raise ChainError(f"cannot rebuild the ticket script: {exc}") from exc
            script_pubkey_hex = script.script_pubkey.hex()
        try:
            result = reissue_ticket(
                self.wallet,
                self.club_pubkey,
                voided_outpoint,
                script_pubkey_hex=script_pubkey_hex,
                fee_rate_sat_vb=self.fee_rate_sat_vb,
            )
        except ReissueError as exc:
            raise ChainError(str(exc), code=exc.code) from exc
        except (*_FAILURES, ValueError) as exc:
            raise ChainError(f"reissue of {voided_outpoint} failed: {exc}") from exc
        return Reissued(result.replacement_txid, result.replacement_vout, result.voided_outpoint)


def chain_from_env(environ: Mapping[str, str] | None = None) -> ChainClient:
    env = os.environ if environ is None else environ
    url = env.get("BITCOIND_RPC_URL")
    if not url:
        return MockChain()
    club_pubkey = env.get("CLUB_PUBKEY")
    if not club_pubkey:
        raise ValueError("BITCOIND_RPC_URL is set but CLUB_PUBKEY is not")
    wallet = BitcoinRpc(
        url,
        user=env.get("BITCOIND_RPC_USER"),
        password=env.get("BITCOIND_RPC_PASSWORD"),
        cookie_file=env.get("BITCOIND_RPC_COOKIE"),
        wallet=env.get("CLUB_WALLET", "club"),
    )
    lookup = BitcoinRpc(
        url,
        user=env.get("BITCOIND_RPC_USER"),
        password=env.get("BITCOIND_RPC_PASSWORD"),
        cookie_file=env.get("BITCOIND_RPC_COOKIE"),
        timeout=float(env.get("GATE_CHAIN_TIMEOUT_S", "0.8")),
    )
    return BitcoindChain(
        wallet,
        club_pubkey,
        lookup=lookup,
        fee_rate_sat_vb=Decimal(env.get("CHAIN_FEE_RATE_SAT_VB", "2")),
        min_confirmations=int(env.get("CHAIN_MIN_CONFIRMATIONS", "1")),
        retry=RetryPolicy(attempts=int(env.get("BITCOIND_ATTEMPTS", "3"))),
        node_name=env.get("CHAIN_NODE_NAME", "club"),
    )
