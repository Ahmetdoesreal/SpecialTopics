"""The real chain: services/chain against a bitcoind club wallet (API-05).

``BitcoindChain`` carries out the ``ChainClient`` operations with the club's
wallet on a regtest or signet node:

- ``mint``: one transaction, one P2WPKH(club) output per seat (CHAIN-04);
- ``wait_confirmed``: polls until the transaction has ``min_confirmations``;
- ``assign``: builds the move PSBT (CHAIN-07), the club wallet signs alone
  (its key controls the mint output), finalizes and broadcasts;
- ``reissue``: checks the lost ticket's output and mints one replacement (CHAIN-14).

Every failure (RPC error, policy rejection, timeout) is a ``ChainError`` so the
routes answer 502 without knowing which layer failed.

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

from campus_tickets_chain.mint import MintError, mint_tickets
from campus_tickets_chain.move import MoveError, TicketInput, build_move_psbt, release_move
from campus_tickets_chain.reissue import ReissueError, reissue_ticket
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT

from campus_tickets_api.chain.client import ChainClient, ChainError, MintedOutputs, Reissued
from campus_tickets_api.chain.mock import MockChain

_FAILURES = (RpcError, MintError, MoveError, OSError)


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
    ) -> None:
        self.wallet = wallet
        # Gate lookups need a short timeout; the wallet client waits for funding/signing.
        self.lookup = lookup if lookup is not None else wallet
        self.club_pubkey = club_pubkey.lower()
        self.fee_rate_sat_vb = fee_rate_sat_vb
        self.min_confirmations = min_confirmations
        self.confirm_timeout_s = confirm_timeout_s
        self.poll_interval_s = poll_interval_s
        self._sleep = sleep
        self._monotonic = monotonic

    def tip_height(self) -> int:
        try:
            return int(self.wallet.call("getblockcount"))
        except _FAILURES as exc:
            raise ChainError(f"cannot read the chain tip: {exc}") from exc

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
            return int(self.wallet.call("gettransaction", txid).get("confirmations", 0))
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
            txid = self.wallet.call("sendrawtransaction", final["hex"])
        except (*_FAILURES, ChainError) as exc:
            try:
                release_move(self.wallet, move)
            except _FAILURES:
                pass
            if isinstance(exc, ChainError):
                raise
            raise ChainError(f"assignment of {outpoint} failed: {exc}") from exc
        return f"{txid}:{move.new_outpoint_vout}"

    def is_unspent(self, outpoint: str) -> bool:
        txid, _, vout = outpoint.partition(":")
        try:
            return self.lookup.call("gettxout", txid, int(vout), True) is not None
        except OSError as exc:  # includes socket timeouts
            raise ChainError(f"node unreachable: {exc}", code="unavailable") from exc
        except (RpcError, ValueError) as exc:
            raise ChainError(f"cannot look up {outpoint}: {exc}") from exc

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
    )
