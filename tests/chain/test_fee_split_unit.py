"""CHAIN-11 (offline): splitting spare coins into fee pool coins."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.funding import (
    FEE_POOL_LABEL,
    MAX_SPLIT_INPUTS,
    MIN_CHANGE_SAT,
    FundingError,
    plan_split,
    split_fee_coins,
    split_vsize,
)
from campus_tickets_chain.rpc import RpcError


def coin(sat, n=0, *, label=None, confirmations=1, safe=True, spendable=True):
    entry = {
        "txid": f"{n:064x}",
        "vout": n % 3,
        "amount": Decimal(sat) / 100_000_000,
        "confirmations": confirmations,
        "safe": safe,
        "spendable": spendable,
        "solvable": True,
    }
    if label:
        entry["label"] = label
    return entry


def test_vsize_counts_inputs_outputs_and_change():
    assert split_vsize(1, 2, change=True) == 11 + 68 + 3 * 31
    assert split_vsize(2, 2, change=False) == 11 + 2 * 68 + 2 * 31


def test_one_big_coin_pays_for_all_with_change():
    plan = plan_split([coin(1_000_000)], missing=4, utxo_sat=10_000, fee_rate_sat_vb=2)
    assert plan.outputs == 4
    assert plan.fee_sat == split_vsize(1, 4, change=True) * 2
    assert plan.change_sat == 1_000_000 - 40_000 - plan.fee_sat
    assert sum(c["sat"] for c in plan.inputs) == 4 * 10_000 + plan.fee_sat + plan.change_sat


def test_largest_coins_first_and_no_more_than_needed():
    coins = [coin(5_000, 1), coin(30_000, 2), coin(25_000, 3), coin(8_000, 4)]
    plan = plan_split(coins, missing=5, utxo_sat=10_000, fee_rate_sat_vb=1)
    assert [c["sat"] for c in plan.inputs] == [30_000, 25_000]
    assert plan.outputs == 5
    assert plan.change_sat == 55_000 - 50_000 - plan.fee_sat


def test_pool_ticket_unconfirmed_and_unsafe_coins_are_never_inputs():
    coins = [
        coin(500_000, 1, label=FEE_POOL_LABEL),
        coin(1_000, 2),  # ticket-sized
        coin(500_000, 3, confirmations=0),
        coin(500_000, 4, safe=False),
        coin(500_000, 5, spendable=False),
        coin(60_000, 6),
    ]
    plan = plan_split(coins, missing=3, utxo_sat=10_000, fee_rate_sat_vb=2)
    assert [c["txid"] for c in plan.inputs] == [f"{6:064x}"]


def test_short_money_makes_as_many_coins_as_it_can():
    plan = plan_split([coin(35_000)], missing=10, utxo_sat=10_000, fee_rate_sat_vb=2)
    assert plan.outputs == 3
    assert plan.change_sat >= MIN_CHANGE_SAT


def test_small_change_goes_to_the_fee_instead_of_a_ticket_sized_coin():
    total = 20_000 + split_vsize(1, 2, change=False) * 2 + 1_500
    plan = plan_split([coin(total)], missing=2, utxo_sat=10_000, fee_rate_sat_vb=2)
    assert plan.outputs == 2
    assert plan.change_sat == 0
    assert plan.fee_sat == total - 20_000


def test_nothing_when_not_even_one_coin_fits():
    assert plan_split([coin(10_100)], missing=2, utxo_sat=10_000, fee_rate_sat_vb=2) is None
    assert plan_split([], missing=2, utxo_sat=10_000, fee_rate_sat_vb=2) is None
    assert plan_split([coin(10**8)], missing=0, utxo_sat=10_000, fee_rate_sat_vb=2) is None


def test_input_count_is_capped():
    coins = [coin(3_000, n) for n in range(MAX_SPLIT_INPUTS + 20)]
    plan = plan_split(coins, missing=50, utxo_sat=10_000, fee_rate_sat_vb=1)
    assert len(plan.inputs) == MAX_SPLIT_INPUTS


@pytest.mark.parametrize("rate", [1, 2, 25])
def test_paid_rate_is_never_below_the_asked_rate(rate):
    plan = plan_split(
        [coin(10**6), coin(7_000, 1)], missing=6, utxo_sat=10_000, fee_rate_sat_vb=rate
    )
    assert plan.fee_sat >= plan.vsize * rate


class SplitWallet:
    def __init__(self, coins, *, allowed=True, complete=True):
        self.coins = coins
        self.allowed = allowed
        self.complete = complete
        self.calls = []

    def call(self, method, *params):
        self.calls.append((method, params))
        if method == "getblockchaininfo":
            return {"chain": "regtest"}
        if method == "getbalances":
            total = sum(c["amount"] for c in self.coins if c["safe"])
            return {"mine": {"trusted": total}}
        if method == "listunspent":
            minconf = params[0] if params else 1
            return [c for c in self.coins if c["confirmations"] >= minconf]
        if method == "getnewaddress":
            return f"pool{len(self.calls)}"
        if method == "getrawchangeaddress":
            return "change"
        if method == "createrawtransaction":
            return "raw"
        if method == "signrawtransactionwithwallet":
            return {"hex": "signed", "complete": self.complete}
        if method == "testmempoolaccept":
            return [{"allowed": self.allowed, "reject-reason": "min relay fee not met"}]
        if method == "sendrawtransaction":
            return "f" * 64
        raise AssertionError(f"unexpected RPC {method}")

    def created(self):
        return next(p for m, p in self.calls if m == "createrawtransaction")


def test_split_spends_exactly_the_planned_coins():
    pool = coin(10_000, 7, label=FEE_POOL_LABEL)
    wallet = SplitWallet([pool, coin(1_000, 8), coin(200_000, 9)])
    result = split_fee_coins(wallet, count=4, utxo_sat=10_000)
    assert result.txid == "f" * 64
    assert (result.created, result.still_missing) == (3, 0)
    inputs, outputs = wallet.created()
    assert inputs == [{"txid": f"{9:064x}", "vout": 0}]
    values = [next(iter(o.values())) for o in outputs]
    assert values[:3] == [Decimal("0.0001")] * 3
    assert sum(values) + Decimal(result.fee_sat) / 10**8 == Decimal("0.002")
    labels = [p for m, p in wallet.calls if m == "getnewaddress"]
    assert labels == [(FEE_POOL_LABEL, "bech32")] * 3
    assert not any(m == "lockunspent" for m, _ in wallet.calls)


def test_split_reports_what_is_still_missing():
    wallet = SplitWallet([coin(25_000, 1)])
    result = split_fee_coins(wallet, count=5, utxo_sat=10_000)
    assert (result.created, result.still_missing) == (2, 3)


def test_full_pool_splits_nothing():
    wallet = SplitWallet(
        [coin(10_000, n, label=FEE_POOL_LABEL) for n in range(2)] + [coin(10**6, 5)]
    )
    assert split_fee_coins(wallet, count=2, utxo_sat=10_000) is None
    assert not any(m == "createrawtransaction" for m, _ in wallet.calls)


def test_no_spare_coin_is_an_error():
    with pytest.raises(FundingError, match="fund the wallet"):
        split_fee_coins(SplitWallet([coin(1_000, 1)]), count=2, utxo_sat=10_000)


def test_node_refusal_is_reported_and_nothing_is_sent():
    wallet = SplitWallet([coin(10**6, 1)], allowed=False)
    with pytest.raises(FundingError, match="min relay fee"):
        split_fee_coins(wallet, count=2, utxo_sat=10_000)
    assert not any(m == "sendrawtransaction" for m, _ in wallet.calls)


def test_unsigned_split_is_not_sent():
    wallet = SplitWallet([coin(10**6, 1)], complete=False)
    with pytest.raises(FundingError, match="sign"):
        split_fee_coins(wallet, count=2, utxo_sat=10_000)


def test_rpc_errors_become_funding_errors():
    wallet = SplitWallet([coin(10**6, 1)])
    original = wallet.call

    def failing(method, *params):
        if method == "sendrawtransaction":
            raise RpcError(method, {"code": -26, "message": "txn-mempool-conflict"})
        return original(method, *params)

    wallet.call = failing
    with pytest.raises(FundingError, match="txn-mempool-conflict"):
        split_fee_coins(wallet, count=2, utxo_sat=10_000)


def test_split_checks_the_fee_rate():
    with pytest.raises(ValueError, match="fee rate"):
        split_fee_coins(SplitWallet([coin(10**6, 1)]), count=2, utxo_sat=10_000, fee_rate_sat_vb=0)
