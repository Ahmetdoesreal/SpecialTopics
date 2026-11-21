"""CHAIN-11 (offline): the low balance warning and the `check` command."""

from __future__ import annotations

import io

import pytest
from campus_tickets_chain import funding
from campus_tickets_chain.funding import PoolStatus, funding_health


def status(confirmed=20, unconfirmed=0, spendable=1_000_000, count=20, utxo=10_000):
    return PoolStatus(
        network="signet",
        target_count=count,
        utxo_sat=utxo,
        confirmed=confirmed,
        unconfirmed=unconfirmed,
        pool_sat=(confirmed + unconfirmed) * utxo,
        spendable_sat=spendable,
    )


def test_full_pool_and_money_is_ok():
    health = funding_health(status())
    assert (health.level, health.moves_left, health.warn_moves, health.problems) == (
        "ok",
        120,
        10,
        (),
    )


def test_few_moves_left_is_low():
    health = funding_health(status(confirmed=4, spendable=50_000))
    assert health.level == "low"
    assert health.moves_left == 9
    assert "Yalnızca 9 taşımaya" in health.problems[0]


def test_unconfirmed_pool_coins_count_as_moves():
    assert funding_health(status(confirmed=0, unconfirmed=20, spendable=0)).level == "ok"


def test_no_money_at_all_is_critical():
    health = funding_health(status(confirmed=0, spendable=9_999))
    assert health.level == "critical"
    assert health.moves_left == 0
    assert "kalmadı" in health.problems[0]
    assert "en az 190001 sat" in health.problems[1]


def test_pool_that_cannot_be_refilled_is_low_even_with_moves_left():
    health = funding_health(status(confirmed=15, spendable=20_000), warn_moves=5)
    assert health.level == "low"
    assert health.problems == (
        "Havuzu tamamlamak için en az 30000 sat daha gerekiyor (5 coin eksik).",
    )


def test_empty_pool_with_spare_money_says_split():
    health = funding_health(status(confirmed=0, spendable=1_000_000))
    assert health.level == "low"
    assert any("split" in p for p in health.problems)


def test_negative_spendable_is_treated_as_zero():
    assert funding_health(status(confirmed=3, spendable=-5)).moves_left == 3


def test_threshold_is_configurable():
    assert funding_health(status(confirmed=20, spendable=0), warn_moves=25).level == "low"
    assert funding_health(status(confirmed=20, spendable=0), warn_moves=20).level == "ok"
    for bad in (0, -1, True, 2.5):
        with pytest.raises(ValueError):
            funding_health(status(), warn_moves=bad)


@pytest.mark.parametrize(
    ("pool", "trusted", "code", "word"),
    [(2, "0.01", 0, "yeterli"), (1, "0.00005", 2, "düşük"), (0, "0", 3, "kritik")],
)
def test_check_command_exit_codes(monkeypatch, pool, trusted, code, word):
    from decimal import Decimal

    coins = [
        {
            "txid": f"{n:064x}",
            "vout": 0,
            "amount": Decimal("0.0001"),
            "confirmations": 1,
            "safe": True,
            "label": funding.FEE_POOL_LABEL,
        }
        for n in range(pool)
    ]

    class Wallet:
        def call(self, method, *params):
            if method == "getblockchaininfo":
                return {"chain": "signet"}
            if method == "getbalances":
                return {"mine": {"trusted": Decimal(trusted) + Decimal("0.0001") * pool}}
            if method == "listunspent":
                return coins
            raise AssertionError(method)

    monkeypatch.setattr(funding, "open_wallet", lambda node, name: Wallet())
    out = io.StringIO()
    argv = ["--user", "u", "--password", "p", "--count", "2", "check", "--warn-moves", "2"]
    assert funding.main(argv, out=out) == code
    assert "kalan taşıma: " in out.getvalue()
    assert word in out.getvalue()
    assert ("UYARI" in out.getvalue()) == (code != 0)
