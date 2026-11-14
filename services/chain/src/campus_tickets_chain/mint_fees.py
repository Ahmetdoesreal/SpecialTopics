"""Fees, size and splitting for minting an event's tickets on signet (CHAIN-05).

A mint pays ``count`` × 1000 sat P2WPKH outputs to the club key (``mint.py``).
Before funding it, this module answers three questions:

- **Which fee rate?** ``estimate_fee_rate`` asks the node (``estimatesmartfee``)
  and falls back to a fixed rate when it has no data, as on a fresh signet or
  regtest node; the result is never below the node's mempool minimum.
- **How big and how expensive?** ``estimate_mint_vsize`` counts the bytes of a
  P2WPKH-funded mint (all 300 outputs: ~9.4 kvB); ``mint_cost`` adds the fee.
- **One transaction or several?** A standard transaction is at most 400 000
  weight units. 300 outputs fit easily, so a mint is normally one transaction
  (the API records one ``mint_txid``). ``split_counts`` splits only if a
  smaller ``max_outputs_per_tx`` is asked for or the size would not be standard.

Dust: every ticket output is checked against Core's dust threshold (294 sat for
P2WPKH) before anything is sent to the node; the wallet drops change that
would be dust (it goes to the fee instead).
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import asdict, dataclass
from decimal import ROUND_CEILING, Decimal
from typing import Any, Protocol

from campus_tickets_chain.mint import (
    MAX_TICKETS_PER_MINT,
    MintError,
    MintResult,
    btc_to_sat,
    mint_tickets,
    plan_mint,
)
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT, dust_limit, varint

MAX_STANDARD_TX_WEIGHT = 400_000  # Bitcoin Core policy (MAX_STANDARD_TX_WEIGHT)
DEFAULT_CONF_TARGET = 6  # blocks; about an hour on signet
FALLBACK_FEE_RATE = Decimal(1)  # sat/vB when the node has no estimate yet
MAX_FEE_RATE = Decimal(100)  # sat/vB; above this something is wrong (signet coins are free)
FEE_RATE_STEP = Decimal("0.001")  # fundrawtransaction takes sat/vB with 3 decimals

P2WPKH_OUTPUT_BYTES = 31  # 8 value + 1 length + 22 script
P2WPKH_INPUT_BYTES = 41  # 32 txid + 4 vout + 1 empty scriptSig + 4 sequence
P2WPKH_INPUT_WITNESS_WU = 108  # 1 item count + (1 + 72) signature + (1 + 33) key
TX_OVERHEAD_BYTES = 8  # version + locktime
SEGWIT_MARKER_WU = 2  # marker + flag


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


# --- Fee rate --------------------------------------------------------------------


@dataclass(frozen=True)
class FeeRate:
    sat_per_vb: Decimal
    source: str  # "estimatesmartfee", "fallback" or "explicit"
    floor_sat_per_vb: Decimal = Decimal(0)


def btc_per_kvb_to_sat_per_vb(value: Decimal | str | float) -> Decimal:
    return Decimal(str(value)) * Decimal(100_000_000) / Decimal(1000)


def _round_up(rate: Decimal) -> Decimal:
    return rate.quantize(FEE_RATE_STEP, rounding=ROUND_CEILING)


def estimate_fee_rate(
    rpc: Rpc,
    *,
    conf_target: int = DEFAULT_CONF_TARGET,
    fallback: Decimal = FALLBACK_FEE_RATE,
    max_rate: Decimal = MAX_FEE_RATE,
) -> FeeRate:
    """The node's conservative estimate, or ``fallback``; never below its mempool minimum."""
    estimate = rpc.call("estimatesmartfee", conf_target, "conservative")
    if estimate.get("feerate") is not None:
        rate, source = btc_per_kvb_to_sat_per_vb(estimate["feerate"]), "estimatesmartfee"
    else:
        rate, source = Decimal(fallback), "fallback"
    mempool = rpc.call("getmempoolinfo")
    floor = max(
        btc_per_kvb_to_sat_per_vb(mempool.get("mempoolminfee", 0)),
        btc_per_kvb_to_sat_per_vb(mempool.get("minrelaytxfee", 0)),
    )
    rate = _round_up(max(rate, floor))
    if rate > max_rate:
        raise MintError(f"fee rate {rate} sat/vB is above the {max_rate} sat/vB limit")
    return FeeRate(rate, source, _round_up(floor))


# --- Size, cost and splitting ------------------------------------------------------


def estimate_mint_weight(outputs: int, *, inputs: int = 1, change: bool = True) -> int:
    """Weight of a mint funded by ``inputs`` P2WPKH coins (signatures at their 72-byte max)."""
    if outputs < 1 or inputs < 1:
        raise ValueError("a mint has at least one output and one input")
    n_out = outputs + (1 if change else 0)
    base = (
        TX_OVERHEAD_BYTES
        + len(varint(inputs))
        + len(varint(n_out))
        + n_out * P2WPKH_OUTPUT_BYTES
        + inputs * P2WPKH_INPUT_BYTES
    )
    return base * 4 + SEGWIT_MARKER_WU + inputs * P2WPKH_INPUT_WITNESS_WU


def estimate_mint_vsize(outputs: int, *, inputs: int = 1, change: bool = True) -> int:
    return math.ceil(estimate_mint_weight(outputs, inputs=inputs, change=change) / 4)


def fee_for(vsize: int, rate: Decimal) -> int:
    return math.ceil(Decimal(vsize) * Decimal(rate))


def max_outputs_per_standard_tx(*, inputs: int) -> int:
    """Most ticket outputs that keep a mint with ``inputs`` coins standard."""
    n = 1
    while estimate_mint_weight(n + 1, inputs=inputs) <= MAX_STANDARD_TX_WEIGHT:
        n += 1
    if estimate_mint_weight(n, inputs=inputs) > MAX_STANDARD_TX_WEIGHT:
        raise ValueError(f"{inputs} inputs leave no room for outputs in a standard transaction")
    return n


def split_counts(
    count: int, *, max_outputs_per_tx: int = MAX_TICKETS_PER_MINT, max_inputs: int = 50
) -> list[int]:
    """Ticket counts per transaction: as few as possible, sizes within one of each other."""
    if isinstance(count, bool) or not isinstance(count, int) or count < 1:
        raise ValueError("count must be a positive integer")
    if max_outputs_per_tx < 1:
        raise ValueError("max_outputs_per_tx must be positive")
    per_tx = min(max_outputs_per_tx, max_outputs_per_standard_tx(inputs=max_inputs))
    batches = math.ceil(count / per_tx)
    small, extra = divmod(count, batches)
    return [small + 1] * extra + [small] * (batches - extra)


@dataclass(frozen=True)
class MintCost:
    count: int
    batches: tuple[int, ...]
    fee_rate: Decimal
    vsize: int
    fee_sat: int
    tickets_sat: int

    @property
    def total_sat(self) -> int:
        return self.tickets_sat + self.fee_sat


def mint_cost(
    count: int,
    fee_rate: Decimal,
    *,
    value_sat: int = TICKET_OUTPUT_VALUE_SAT,
    inputs_per_tx: int = 1,
    max_outputs_per_tx: int = MAX_TICKETS_PER_MINT,
) -> MintCost:
    """What minting ``count`` tickets costs at ``fee_rate`` (an estimate before funding)."""
    limit = dust_limit(bytes([0x00, 0x14]) + bytes(20))  # any P2WPKH scriptPubKey
    if value_sat < limit:
        raise ValueError(f"ticket outputs of {value_sat} sat are dust (limit {limit} sat)")
    batches = tuple(split_counts(count, max_outputs_per_tx=max_outputs_per_tx))
    vsize = sum(estimate_mint_vsize(n, inputs=inputs_per_tx) for n in batches)
    return MintCost(
        count=count,
        batches=batches,
        fee_rate=Decimal(fee_rate),
        vsize=vsize,
        fee_sat=sum(
            fee_for(estimate_mint_vsize(n, inputs=inputs_per_tx), fee_rate) for n in batches
        ),
        tickets_sat=count * value_sat,
    )


# --- Minting ----------------------------------------------------------------------


@dataclass(frozen=True)
class EventMint:
    fee_rate: FeeRate
    cost: MintCost
    results: tuple[MintResult, ...]

    @property
    def outpoints(self) -> list[tuple[str, int]]:
        """(txid, vout) of every ticket, in ticket order across the transactions."""
        return [(r.txid, vout) for r in self.results for vout in r.ticket_vouts]

    @property
    def fee_sat(self) -> int:
        return sum(r.fee_sat for r in self.results)


def check_funds(wallet: Rpc, cost: MintCost) -> int:
    """The wallet's trusted balance; MintError if it cannot pay the estimated total."""
    balance = btc_to_sat(wallet.call("getbalances")["mine"]["trusted"])
    if balance < cost.total_sat:
        raise MintError(
            f"the club wallet has {balance} sat; minting {cost.count} tickets needs about "
            f"{cost.total_sat} sat ({cost.tickets_sat} for tickets + {cost.fee_sat} fee)"
        )
    return balance


def mint_event(
    wallet: Rpc,
    club_pubkey: str,
    count: int,
    *,
    fee_rate: Decimal | None = None,
    conf_target: int = DEFAULT_CONF_TARGET,
    max_outputs_per_tx: int = MAX_TICKETS_PER_MINT,
    value_sat: int = TICKET_OUTPUT_VALUE_SAT,
    broadcast: bool = True,
) -> EventMint:
    """Estimate the fee, check funds and dust, then mint in as few transactions as allowed.

    With ``broadcast=False`` each batch is a dry run on its own (the next batch
    may reuse the same coins).
    """
    plan_mint(club_pubkey, min(count, MAX_TICKETS_PER_MINT), value_sat)  # key and dust checks
    rate = (
        FeeRate(_round_up(Decimal(fee_rate)), "explicit")
        if fee_rate is not None
        else estimate_fee_rate(wallet, conf_target=conf_target)
    )
    cost = mint_cost(
        count, rate.sat_per_vb, value_sat=value_sat, max_outputs_per_tx=max_outputs_per_tx
    )
    check_funds(wallet, cost)
    results = tuple(
        mint_tickets(
            wallet,
            club_pubkey,
            batch,
            value_sat=value_sat,
            fee_rate_sat_vb=rate.sat_per_vb,
            broadcast=broadcast,
        )
        for batch in cost.batches
    )
    return EventMint(rate, cost, results)


# --- CLI --------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    """``python -m campus_tickets_chain.mint_fees --count 300``: print the mint estimate."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--count", type=int, default=MAX_TICKETS_PER_MINT)
    parser.add_argument("--fee-rate", type=Decimal, default=None, help="sat/vB (default: node)")
    parser.add_argument("--max-outputs-per-tx", type=int, default=MAX_TICKETS_PER_MINT)
    parser.add_argument("--rpc-url", help="bitcoind RPC URL, e.g. http://127.0.0.1:38332")
    parser.add_argument("--cookie", help="path to bitcoind's .cookie file")
    parser.add_argument("--wallet", default="club")
    args = parser.parse_args(argv)

    if args.fee_rate is not None:
        rate = FeeRate(_round_up(args.fee_rate), "explicit")
    elif args.rpc_url and args.cookie:
        from campus_tickets_chain.funding import check_network
        from campus_tickets_chain.rpc import BitcoinRpc

        node = BitcoinRpc(args.rpc_url, cookie_file=args.cookie, wallet=args.wallet)
        check_network(node)
        rate = estimate_fee_rate(node)
    else:
        parser.error("give --fee-rate or --rpc-url and --cookie")
    cost = mint_cost(args.count, rate.sat_per_vb, max_outputs_per_tx=args.max_outputs_per_tx)
    report = {
        "fee_rate": {**asdict(rate), "sat_per_vb": str(rate.sat_per_vb)},
        **{k: v for k, v in asdict(cost).items() if k != "fee_rate"},
        "total_sat": cost.total_sat,
    }
    json.dump(report, sys.stdout, indent=2, default=str)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
