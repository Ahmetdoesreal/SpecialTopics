"""Mint all of an event's tickets in one transaction (CHAIN-04).

Each ticket is a ``TICKET_OUTPUT_VALUE_SAT`` P2WPKH output locked to the club key,
at vouts ``0 .. count-1``; the wallet adds inputs and puts change last.
``createrawtransaction`` refuses repeated addresses, so the outputs are
serialized here and handed to ``fundrawtransaction``.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Protocol

from campus_tickets_chain.tx import (
    TICKET_OUTPUT_VALUE_SAT,
    TxOut,
    check_not_dust,
    p2wpkh_script,
    serialize_unsigned,
)

MAX_TICKETS_PER_MINT = 300  # contracts: EventInput.capacity maximum
SAT_PER_BTC = Decimal(100_000_000)


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


class MintError(RuntimeError):
    pass


def btc_to_sat(value: Decimal | int | str) -> int:
    sats = Decimal(str(value)) * SAT_PER_BTC
    if sats != sats.to_integral_value():
        raise ValueError(f"{value} BTC is not a whole number of satoshis")
    return int(sats)


@dataclass(frozen=True)
class MintPlan:
    club_pubkey: str
    count: int
    value_sat: int
    script_pubkey: bytes

    @property
    def outputs(self) -> list[TxOut]:
        return [TxOut(self.value_sat, self.script_pubkey)] * self.count

    def unsigned_hex(self) -> str:
        return serialize_unsigned(self.outputs).hex()


def plan_mint(club_pubkey: str, count: int, value_sat: int = TICKET_OUTPUT_VALUE_SAT) -> MintPlan:
    """Validate the request and build the outputs (no node needed)."""
    if isinstance(count, bool) or not isinstance(count, int):
        raise TypeError("count must be an integer")
    if not 1 <= count <= MAX_TICKETS_PER_MINT:
        raise ValueError(f"count must be between 1 and {MAX_TICKETS_PER_MINT}, got {count}")
    script = p2wpkh_script(bytes.fromhex(club_pubkey))
    check_not_dust(TxOut(value_sat, script))
    return MintPlan(
        club_pubkey=club_pubkey.lower(), count=count, value_sat=value_sat, script_pubkey=script
    )


@dataclass(frozen=True)
class MintResult:
    txid: str
    hex: str
    ticket_vouts: tuple[int, ...]
    value_sat: int
    script_pubkey_hex: str
    fee_sat: int
    change_vout: int | None
    broadcast: bool


def _check_outputs(plan: MintPlan, decoded: dict[str, Any]) -> int | None:
    vouts = decoded["vout"]
    if len(vouts) not in (plan.count, plan.count + 1):
        raise MintError(f"funded transaction has {len(vouts)} outputs, expected {plan.count}(+1)")
    for index, out in enumerate(vouts[: plan.count]):
        if out["n"] != index or btc_to_sat(out["value"]) != plan.value_sat:
            raise MintError(f"output {index} is not a {plan.value_sat} sat ticket output")
        if out["scriptPubKey"]["hex"] != plan.script_pubkey.hex():
            raise MintError(f"output {index} is not locked to the club key")
    return plan.count if len(vouts) == plan.count + 1 else None


def _unlock(wallet: Rpc, tx_hex: str) -> None:
    """Release the inputs fundrawtransaction locked (lockUnspents)."""
    vin = wallet.call("decoderawtransaction", tx_hex)["vin"]
    wallet.call("lockunspent", True, [{"txid": i["txid"], "vout": i["vout"]} for i in vin])


def mint_tickets(
    wallet: Rpc,
    club_pubkey: str,
    count: int,
    *,
    value_sat: int = TICKET_OUTPUT_VALUE_SAT,
    fee_rate_sat_vb: Decimal | int = 2,
    broadcast: bool = True,
) -> MintResult:
    """Fund, sign, check and (by default) broadcast a mint transaction from ``wallet``."""
    plan = plan_mint(club_pubkey, count, value_sat)
    funded = wallet.call(
        "fundrawtransaction",
        plan.unsigned_hex(),
        {"changePosition": plan.count, "fee_rate": fee_rate_sat_vb, "lockUnspents": True},
        False,  # iswitness: the unsigned tx has no inputs, decode it as non-witness
    )
    try:
        signed = wallet.call("signrawtransactionwithwallet", funded["hex"])
        if not signed.get("complete"):
            raise MintError(f"wallet could not sign the mint: {signed.get('errors')}")
        decoded = wallet.call("decoderawtransaction", signed["hex"])
        change_vout = _check_outputs(plan, decoded)
        (accept,) = wallet.call("testmempoolaccept", [signed["hex"]])
        if not accept.get("allowed"):
            raise MintError(f"mint rejected by mempool policy: {accept.get('reject-reason')}")
        txid = wallet.call("sendrawtransaction", signed["hex"]) if broadcast else decoded["txid"]
    except Exception:
        inputs = [
            {"txid": i["txid"], "vout": i["vout"]}
            for i in wallet.call("decoderawtransaction", funded["hex"])["vin"]
        ]
        wallet.call("lockunspent", True, inputs)
        raise
    if not broadcast:
        inputs = [{"txid": i["txid"], "vout": i["vout"]} for i in decoded["vin"]]
        wallet.call("lockunspent", True, inputs)
    return MintResult(
        txid=txid,
        hex=signed["hex"],
        ticket_vouts=tuple(range(plan.count)),
        value_sat=plan.value_sat,
        script_pubkey_hex=plan.script_pubkey.hex(),
        fee_sat=btc_to_sat(funded["fee"]),
        change_vout=change_vout,
        broadcast=broadcast,
    )
