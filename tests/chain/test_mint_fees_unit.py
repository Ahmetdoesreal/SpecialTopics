"""CHAIN-05: mint size, fee and splitting without a node."""

from __future__ import annotations

import json
from decimal import Decimal

import pytest
from campus_tickets_chain.mint import MintError
from campus_tickets_chain.mint_fees import (
    MAX_STANDARD_TX_WEIGHT,
    EventMint,
    FeeRate,
    btc_per_kvb_to_sat_per_vb,
    check_funds,
    estimate_fee_rate,
    estimate_mint_vsize,
    estimate_mint_weight,
    fee_for,
    main,
    max_outputs_per_standard_tx,
    mint_cost,
    mint_event,
    split_counts,
)


class FakeNode:
    def __init__(
        self, *, estimate=None, mempoolminfee="0.00001", minrelaytxfee="0.00001", trusted="1"
    ):
        self.estimate = estimate
        self.mempool = {
            "mempoolminfee": Decimal(mempoolminfee),
            "minrelaytxfee": Decimal(minrelaytxfee),
        }
        self.trusted = Decimal(trusted)
        self.calls = []

    def call(self, method, *params):
        self.calls.append(method)
        if method == "estimatesmartfee":
            return (
                {"feerate": self.estimate}
                if self.estimate is not None
                else {"errors": ["Insufficient data"], "blocks": 0}
            )
        if method == "getmempoolinfo":
            return self.mempool
        if method == "getbalances":
            return {"mine": {"trusted": self.trusted}}
        raise AssertionError(f"unexpected call {method}")


def test_vsize_counts_every_output_and_input():
    # 300 tickets + change, one input: 8 + 1 + 3 + 301*31 + 41 base bytes, 2 + 108 WU witness.
    assert estimate_mint_weight(300) == (8 + 1 + 3 + 301 * 31 + 41) * 4 + 2 + 108
    assert estimate_mint_vsize(300) == 9412
    assert estimate_mint_vsize(300, change=False) == 9412 - 31
    assert estimate_mint_vsize(1) == 141  # one ticket + change, like a normal payment
    # Each extra P2WPKH input adds 41 bytes + 108 WU = 68 vB.
    assert estimate_mint_vsize(300, inputs=2) - estimate_mint_vsize(300) == 68
    # The outputs varint grows from 1 to 3 bytes at 253 outputs.
    assert estimate_mint_vsize(252) - estimate_mint_vsize(251) == 31 + 2


def test_rate_conversions_and_rounding():
    assert btc_per_kvb_to_sat_per_vb("0.00001") == Decimal(1)
    assert btc_per_kvb_to_sat_per_vb(Decimal("0.00012345")) == Decimal("12.345")
    assert fee_for(9412, Decimal("1.2")) == 11295  # 11294.4 rounds up
    assert fee_for(141, Decimal(1)) == 141


def test_fee_rate_from_the_node():
    rate = estimate_fee_rate(FakeNode(estimate=Decimal("0.00002500")))
    assert rate == FeeRate(Decimal("2.500"), "estimatesmartfee", Decimal("1.000"))


def test_fee_rate_falls_back_without_data_and_respects_the_mempool_floor():
    assert estimate_fee_rate(FakeNode()).sat_per_vb == Decimal(1)
    assert estimate_fee_rate(FakeNode()).source == "fallback"
    # A full mempool raises the minimum above the estimate: use the minimum.
    busy = FakeNode(estimate=Decimal("0.00001"), mempoolminfee="0.000031234")
    assert estimate_fee_rate(busy).sat_per_vb == Decimal("3.124")
    assert estimate_fee_rate(FakeNode(), fallback=Decimal("0.1")).sat_per_vb == Decimal(1)


def test_an_absurd_fee_rate_is_refused():
    with pytest.raises(MintError, match="above"):
        estimate_fee_rate(FakeNode(estimate=Decimal("0.01")))  # 1000 sat/vB


def test_300_tickets_fit_one_standard_transaction():
    assert estimate_mint_weight(300, inputs=50) < MAX_STANDARD_TX_WEIGHT
    assert split_counts(300) == [300]
    limit = max_outputs_per_standard_tx(inputs=50)
    assert estimate_mint_weight(limit, inputs=50) <= MAX_STANDARD_TX_WEIGHT
    assert estimate_mint_weight(limit + 1, inputs=50) > MAX_STANDARD_TX_WEIGHT


@pytest.mark.parametrize(
    ("count", "per_tx", "batches"),
    [
        (300, 300, [300]),
        (300, 120, [100, 100, 100]),
        (301, 300, [151, 150]),
        (7, 3, [3, 2, 2]),
        (1, 300, [1]),
    ],
)
def test_split_counts_balances_batches(count, per_tx, batches):
    assert split_counts(count, max_outputs_per_tx=per_tx) == batches
    assert sum(batches) == count


@pytest.mark.parametrize("count", [0, -1, True, 1.5])
def test_split_counts_needs_a_positive_count(count):
    with pytest.raises(ValueError):
        split_counts(count)


def test_mint_cost_for_300_tickets_on_signet():
    cost = mint_cost(300, Decimal(1))
    assert cost.batches == (300,)
    assert cost.tickets_sat == 300_000
    assert cost.fee_sat == 9412
    assert cost.total_sat == 309_412
    split = mint_cost(300, Decimal(1), max_outputs_per_tx=100)
    assert split.batches == (100, 100, 100)
    assert split.fee_sat == 3 * estimate_mint_vsize(100) > cost.fee_sat  # splitting costs more


@pytest.mark.parametrize(("value", "ok"), [(293, False), (294, True), (1000, True)])
def test_mint_cost_checks_dust(value, ok):
    if ok:
        assert mint_cost(10, Decimal(1), value_sat=value).tickets_sat == 10 * value
    else:
        with pytest.raises(ValueError, match="dust"):
            mint_cost(10, Decimal(1), value_sat=value)


def test_check_funds_names_what_is_missing():
    cost = mint_cost(300, Decimal(1))
    assert check_funds(FakeNode(trusted="0.00309412"), cost) == 309_412
    with pytest.raises(MintError, match="309411 sat; minting 300 tickets needs about 309412"):
        check_funds(FakeNode(trusted="0.00309411"), cost)


def test_mint_event_checks_dust_and_funds_before_funding():
    club = "02" + "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
    with pytest.raises(ValueError, match="dust"):
        mint_event(FakeNode(), club, 10, value_sat=293)
    poor = FakeNode(trusted="0.0001")
    with pytest.raises(MintError, match="needs about"):
        mint_event(poor, club, 300)
    assert "fundrawtransaction" not in poor.calls


def test_event_mint_outpoints_follow_ticket_order():
    from campus_tickets_chain.mint import MintResult

    def result(txid, n):
        return MintResult(txid, "", tuple(range(n)), 1000, "", 0, None, False)

    mint = EventMint(
        FeeRate(Decimal(1), "explicit"), mint_cost(5, Decimal(1)), (result("a", 3), result("b", 2))
    )
    assert mint.outpoints == [("a", 0), ("a", 1), ("a", 2), ("b", 0), ("b", 1)]


def test_cli_prints_the_estimate(capsys):
    assert main(["--count", "300", "--fee-rate", "1.2"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["batches"] == [300]
    assert report["vsize"] == 9412
    assert report["total_sat"] == 300_000 + 11295
    assert report["fee_rate"]["source"] == "explicit"
