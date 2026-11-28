"""Raise the fee of a stuck club transaction by replacing it (RBF, BIP125) (CHAIN-06).

The replacement spends the same inputs and has the same outputs **in the same
order**; only the wallet's change output is smaller, by the extra fee. (Bitcoin
Core's ``bumpfee`` moves the change to a random position, which would shift the
ticket outputs' vouts.) It is signed by the club wallet and checked before it is
broadcast: every output except the change must be byte-for-byte the original's,
at the same vout. A mint's ticket outputs keep their vouts, but the txid changes,
so each ticket id ``txid:vout`` moves to the new txid: ``FeeBump.moved`` maps old
ids to new ones, and nothing may be recorded for the old ids until the
replacement confirms.

Only transactions the club wallet can sign alone can be bumped this way (mints
and assignments). A transfer also needs the holder's signature; the wallet
cannot complete it and ``RbfError("needs_other_signatures")`` is raised.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_CEILING, Decimal
from typing import Any, Protocol

from campus_tickets_chain.confirmations import fee_rate_of
from campus_tickets_chain.mint import btc_to_sat
from campus_tickets_chain.mint_fees import (
    DEFAULT_CONF_TARGET,
    FEE_RATE_STEP,
    MAX_FEE_RATE,
    btc_per_kvb_to_sat_per_vb,
    estimate_fee_rate,
)
from campus_tickets_chain.psbt import Tx, TxIn
from campus_tickets_chain.rpc import RpcError
from campus_tickets_chain.tx import TxOut, dust_limit

DEFAULT_INCREMENTAL_RELAY = Decimal(1)  # sat/vB, Bitcoin Core's -incrementalrelayfee


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


class RbfError(RuntimeError):
    """``code`` is one of: confirmed, conflicted, not_in_mempool, fee_too_high,
    no_change, needs_other_signatures, outputs_changed, rejected."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class FeeBump:
    original_txid: str
    txid: str
    hex: str
    original_fee_sat: int
    fee_sat: int
    original_fee_rate: Decimal  # sat/vB
    fee_rate: Decimal  # sat/vB asked for
    kept_vouts: tuple[int, ...]  # outputs that are the original's, at the same vout

    @property
    def moved(self) -> dict[str, str]:
        """Old ``txid:vout`` -> new ``txid:vout`` for every kept output."""
        return {f"{self.original_txid}:{v}": f"{self.txid}:{v}" for v in self.kept_vouts}


def _round_up(rate: Decimal) -> Decimal:
    return rate.quantize(FEE_RATE_STEP, rounding=ROUND_CEILING)


def incremental_relay_rate(wallet: Rpc) -> Decimal:
    """The node's incremental relay fee in sat/vB (what a replacement must add)."""
    try:
        value = wallet.call("getnetworkinfo").get("incrementalfee")
    except RpcError:
        value = None
    return DEFAULT_INCREMENTAL_RELAY if value is None else btc_per_kvb_to_sat_per_vb(value)


def replacement_rate(
    wallet: Rpc,
    current: Decimal,
    *,
    fee_rate: Decimal | int | None = None,
    conf_target: int = DEFAULT_CONF_TARGET,
) -> Decimal:
    """The rate to ask for: the explicit one, else the estimate for ``conf_target``;
    never below ``current`` + the incremental relay fee (BIP125 rule 4)."""
    floor = current + incremental_relay_rate(wallet)
    wanted = (
        Decimal(fee_rate)
        if fee_rate is not None
        # No cap here: bump_fee compares the result with its own max_fee_rate.
        else estimate_fee_rate(
            wallet, conf_target=conf_target, max_rate=Decimal("Infinity")
        ).sat_per_vb
    )
    return _round_up(max(wanted, floor))


def _change_vouts(wallet: Rpc, decoded: dict[str, Any]) -> set[int]:
    change = set()
    for out in decoded["vout"]:
        address = out["scriptPubKey"].get("address")
        if address and wallet.call("getaddressinfo", address).get("ischange"):
            change.add(out["n"])
    return change


def _check_outputs(
    original: dict[str, Any], replacement: dict[str, Any], change: set[int]
) -> tuple[int, ...]:
    kept = [out for out in original["vout"] if out["n"] not in change]
    new = {out["n"]: out for out in replacement["vout"]}
    for out in kept:
        twin = new.get(out["n"])
        if (
            twin is None
            or twin["scriptPubKey"]["hex"] != out["scriptPubKey"]["hex"]
            or btc_to_sat(twin["value"]) != btc_to_sat(out["value"])
        ):
            raise RbfError("outputs_changed", f"the replacement changes output {out['n']}")
    if len(replacement["vout"]) > len(original["vout"]):
        raise RbfError("outputs_changed", "the replacement adds an output")
    return tuple(out["n"] for out in kept)


def bump_fee(
    wallet: Rpc,
    txid: str,
    *,
    fee_rate: Decimal | int | None = None,
    conf_target: int = DEFAULT_CONF_TARGET,
    max_fee_rate: Decimal = MAX_FEE_RATE,
) -> FeeBump:
    """Replace the unconfirmed wallet transaction ``txid`` by one paying more."""
    txid = txid.lower()
    tx = wallet.call("gettransaction", txid)
    confirmations = int(tx.get("confirmations", 0))
    if confirmations > 0:
        raise RbfError("confirmed", f"{txid} is already confirmed")
    if confirmations < 0:
        raise RbfError("conflicted", f"{txid} conflicts with a confirmed transaction")
    try:
        entry = wallet.call("getmempoolentry", txid)
    except RpcError as error:
        raise RbfError("not_in_mempool", f"{txid} is not in the mempool") from error
    current = fee_rate_of(entry)
    rate = replacement_rate(wallet, current, fee_rate=fee_rate, conf_target=conf_target)
    if rate > max_fee_rate:
        raise RbfError("fee_too_high", f"{rate} sat/vB is above the {max_fee_rate} sat/vB limit")

    original = wallet.call("decoderawtransaction", tx["hex"])
    change = _change_vouts(wallet, original)
    if len(change) != 1:
        raise RbfError("no_change", f"{txid} has no single change output to take the fee from")
    (change_vout,) = change
    old_fee = btc_to_sat(entry["fees"]["base"])
    parsed = Tx.parse(bytes.fromhex(tx["hex"]))
    # A new signature may be one byte longer per input: count that in the size.
    vsize = original["vsize"] + -(-len(parsed.inputs) // 4)
    fee = int((rate * vsize).to_integral_value(rounding=ROUND_CEILING))
    outputs = list(parsed.outputs)
    change_out = outputs[change_vout]
    new_change = change_out.value - (fee - old_fee)
    if new_change < dust_limit(change_out.script_pubkey):
        raise RbfError("no_change", f"the change of {txid} cannot pay {fee} sat")
    outputs[change_vout] = TxOut(new_change, change_out.script_pubkey)
    unsigned = Tx(
        parsed.version,
        tuple(TxIn(i.prevout, b"", i.sequence) for i in parsed.inputs),
        tuple(outputs),
        parsed.locktime,
    )
    signed = wallet.call("signrawtransactionwithwallet", unsigned.serialize().hex())
    if not signed.get("complete"):
        raise RbfError(
            "needs_other_signatures",
            f"{txid} has inputs the club wallet cannot sign; bump it with a child (CPFP)",
        )
    replacement = wallet.call("decoderawtransaction", signed["hex"])
    kept = _check_outputs(original, replacement, change)
    (accept,) = wallet.call("testmempoolaccept", [signed["hex"]])
    if not accept.get("allowed"):
        raise RbfError("rejected", f"replacement rejected: {accept.get('reject-reason')}")
    new_txid = wallet.call("sendrawtransaction", signed["hex"])
    return FeeBump(
        original_txid=txid,
        txid=new_txid,
        hex=signed["hex"],
        original_fee_sat=old_fee,
        fee_sat=fee,
        original_fee_rate=current,
        fee_rate=rate,
        kept_vouts=kept,
    )
