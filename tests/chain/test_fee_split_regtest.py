"""CHAIN-11: splitting spare coins into fee pool coins against bitcoind (regtest)."""

from __future__ import annotations

import pytest
from campus_tickets_chain.funding import (
    FEE_POOL_LABEL,
    main,
    mine_to_wallet,
    open_wallet,
    pool_status,
    split_fee_coins,
)
from campus_tickets_chain.mint import btc_to_sat, mint_tickets
from campus_tickets_chain.rpc import BitcoinRpc

pytestmark = pytest.mark.regtest


@pytest.fixture(scope="module")
def node(regtest) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}", user=regtest.user, password=regtest.password
    )


@pytest.fixture(scope="module")
def club(node) -> BitcoinRpc:
    wallet = open_wallet(node, "club-split")
    mine_to_wallet(wallet)
    return wallet


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def test_split_makes_pool_coins_and_leaves_tickets_alone(club):
    key = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    minted = mint_tickets(club, key, 3)
    mine(club)
    result = split_fee_coins(club, count=5, utxo_sat=10_000, fee_rate_sat_vb=3)
    assert (result.created, result.still_missing) == (5, 0)

    tx = club.call("getrawtransaction", result.txid, True)
    spent = {(i["txid"], i["vout"]) for i in tx["vin"]}
    assert not spent & {(minted.txid, v) for v in range(3)}
    assert len(tx["vin"]) == 1
    assert [btc_to_sat(o["value"]) for o in tx["vout"]].count(10_000) == 5
    assert result.fee_sat / tx["vsize"] >= 3

    status = pool_status(club, count=5, utxo_sat=10_000)
    assert (status.confirmed, status.unconfirmed) == (0, 5)
    assert split_fee_coins(club, count=5, utxo_sat=10_000) is None
    mine(club)
    assert pool_status(club, count=5, utxo_sat=10_000).ready
    assert club.call("listlockunspent") == []


def test_split_never_spends_pool_coins(club):
    pool = {
        (c["txid"], c["vout"])
        for c in club.call("listunspent", 1)
        if c.get("label") == FEE_POOL_LABEL
    }
    result = split_fee_coins(club, count=len(pool) + 2, utxo_sat=10_000)
    tx = club.call("getrawtransaction", result.txid, True)
    assert not pool & {(i["txid"], i["vout"]) for i in tx["vin"]}
    mine(club)


def test_a_small_wallet_gets_what_its_money_allows(node, club):
    small = open_wallet(node, "club-split-small")
    club.call("sendtoaddress", small.call("getnewaddress", "", "bech32"), 0.00032)
    mine(club)
    result = split_fee_coins(small, count=10, utxo_sat=10_000, fee_rate_sat_vb=1)
    assert (result.created, result.still_missing) == (3, 7)
    mine(club)
    assert pool_status(small, count=10, utxo_sat=10_000).confirmed == 3


def test_cli_split(regtest, capsys):
    base = [
        "--rpc",
        f"http://127.0.0.1:{regtest.rpc_port}",
        "--user",
        regtest.user,
        "--password",
        regtest.password,
        "--wallet",
        "club-split-cli",
        "--count",
        "4",
    ]
    assert main([*base, "mine"]) == 0
    capsys.readouterr()
    assert main([*base, "split"]) == 0
    assert "4 ücret coin'i oluşturuldu" in capsys.readouterr().out
