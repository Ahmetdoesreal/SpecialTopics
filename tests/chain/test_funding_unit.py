"""CHAIN-10 (offline): funding rules, pool accounting, CLI and the signet compose files."""

from __future__ import annotations

import io
from decimal import Decimal
from pathlib import Path

import pytest
import yaml
from campus_tickets_chain import funding
from campus_tickets_chain.funding import (
    FEE_POOL_LABEL,
    FundingError,
    PoolStatus,
    mine_to_wallet,
    pool_status,
    receive_address,
    refill_pool,
    wait_for_balance,
)

ROOT = Path(__file__).resolve().parents[2]


class FakeWallet:
    def __init__(self, chain="signet", trusted="0.01", coins=()):
        self.chain = chain
        self.trusted = Decimal(trusted)
        self.coins = list(coins)
        self.calls = []

    def call(self, method, *params):
        self.calls.append(method)
        if method == "getblockchaininfo":
            return {"chain": self.chain}
        if method == "getbalances":
            return {"mine": {"trusted": self.trusted}}
        if method == "listunspent":
            return self.coins
        if method == "getnewaddress":
            return "tb1qfake"
        raise AssertionError(f"unexpected RPC {method}")


def coin(sat, *, label=None, confirmations=1, safe=True):
    entry = {
        "txid": "ab" * 32,
        "vout": 0,
        "amount": Decimal(sat) / 100_000_000,
        "confirmations": confirmations,
        "safe": safe,
    }
    if label:
        entry["label"] = label
    return entry


def test_mainnet_is_refused_before_anything_else():
    wallet = FakeWallet("main")
    for action in (receive_address, pool_status, refill_pool, lambda w: wait_for_balance(w, 1)):
        with pytest.raises(FundingError, match="regtest or signet"):
            action(wallet)
    assert set(wallet.calls) == {"getblockchaininfo"}


def test_mining_only_on_regtest():
    with pytest.raises(FundingError, match="faucet"):
        mine_to_wallet(FakeWallet("signet"))
    with pytest.raises(ValueError):
        mine_to_wallet(FakeWallet("regtest"), 0)


def test_faucet_address_is_labelled():
    wallet = FakeWallet()
    wallet.call = lambda method, *params: (
        {"chain": "signet"} if method == "getblockchaininfo" else params
    )
    assert receive_address(wallet) == (funding.FAUCET_LABEL, "bech32")


def test_pool_status_counts_only_labelled_coins():
    wallet = FakeWallet(
        trusted="0.00131000",
        coins=[
            coin(10_000, label=FEE_POOL_LABEL),
            coin(10_000, label=FEE_POOL_LABEL),
            coin(10_000, label=FEE_POOL_LABEL, confirmations=0),  # our refill, in the mempool
            coin(1_000),  # a ticket output: never part of the pool
            coin(100_000),
        ],
    )
    status = pool_status(wallet, count=5)
    assert (status.confirmed, status.unconfirmed, status.pool_sat) == (2, 1, 30_000)
    assert status.missing == 2 and not status.ready
    assert status.spendable_sat == 131_000 - 30_000


def test_unsafe_pool_coins_are_not_subtracted_from_the_balance():
    # Someone else's unconfirmed payment to a pool address is not in "trusted".
    wallet = FakeWallet(trusted="0.001", coins=[coin(10_000, label=FEE_POOL_LABEL, safe=False)])
    assert pool_status(wallet, count=1).spendable_sat == 100_000


def test_full_pool():
    status = PoolStatus(
        "signet", 2, 10_000, confirmed=3, unconfirmed=0, pool_sat=0, spendable_sat=0
    )
    assert status.ready and status.missing == 0


@pytest.mark.parametrize(
    ("count", "utxo_sat"),
    [(0, 10_000), (201, 10_000), (True, 10_000), (5, 1_000), (5, 1_999), (5, 10_000.5)],
)
def test_pool_arguments(count, utxo_sat):
    with pytest.raises(ValueError):
        pool_status(FakeWallet(), count=count, utxo_sat=utxo_sat)


def test_refill_needs_enough_money_outside_the_pool():
    wallet = FakeWallet(trusted="0.0002")
    with pytest.raises(FundingError, match="need 30000 sat"):
        refill_pool(wallet, count=3)
    assert "send" not in wallet.calls


def test_refill_fee_rate_is_checked():
    with pytest.raises(ValueError, match="fee rate"):
        refill_pool(FakeWallet(trusted="1"), count=1, fee_rate_sat_vb=0)


def test_wait_for_balance_polls_until_it_arrives():
    wallet = FakeWallet(trusted="0")
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        if len(slept) == 2:
            wallet.trusted = Decimal("0.0025")

    assert wait_for_balance(wallet, 250_000, poll_s=30, sleep=sleep, clock=lambda: 0) == 250_000
    assert slept == [30, 30]


def test_wait_for_balance_gives_up():
    now = [0.0]
    wallet = FakeWallet(trusted="0.0001")

    def sleep(seconds):
        now[0] += seconds

    with pytest.raises(FundingError, match="10000 sat after 60 s"):
        wait_for_balance(wallet, 20_000, timeout_s=60, poll_s=30, sleep=sleep, clock=lambda: now[0])


def test_cli_reports_errors_without_a_traceback(capsys):
    assert funding.main(["status"]) == 1  # no credentials
    assert "credentials" in capsys.readouterr().err


def test_cli_status(monkeypatch):
    wallet = FakeWallet(trusted="0.0005", coins=[coin(10_000, label=FEE_POOL_LABEL)])
    monkeypatch.setattr(funding, "open_wallet", lambda node, name: wallet)
    out = io.StringIO()
    argv = ["--user", "u", "--password", "p", "--count", "2", "status"]
    assert funding.main(argv, out=out) == 0
    assert "havuz: 1/2 onaylı" in out.getvalue()
    assert "1 eksik" in out.getvalue()


# --- docker/chain ---------------------------------------------------------------


def test_signet_compose_keeps_rpc_local_and_requires_a_password():
    compose = yaml.safe_load((ROOT / "docker/chain/compose.yml").read_text())
    service = compose["services"]["signet"]
    rpc_ports = [p for p in service["ports"] if p.endswith(":38332")]
    assert rpc_ports == ["127.0.0.1:38332:38332"]
    assert "-rpcpassword=${SIGNET_RPC_PASSWORD:?set SIGNET_RPC_PASSWORD}" in service["command"]
    assert service["build"]["context"] == "../bitcoind"  # the pinned, checksummed image
    assert (ROOT / "docker/bitcoind/Dockerfile").exists()


def test_signet_conf():
    lines = (ROOT / "docker/chain/bitcoin.conf").read_text().splitlines()
    settings = dict(
        line.split("=", 1) for line in lines if "=" in line and not line.startswith("#")
    )
    assert settings["signet"] == "1"
    assert "txindex" not in settings  # incompatible with prune
    assert int(settings["prune"]) >= 550
    assert "rpcpassword" not in settings and "rpcuser" not in settings  # from the environment
