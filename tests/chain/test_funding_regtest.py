"""CHAIN-10: club wallet funding and the fee pool against a real bitcoind (regtest)."""

from __future__ import annotations

import pytest
from campus_tickets_chain.funding import (
    FEE_POOL_LABEL,
    FundingError,
    main,
    mine_to_wallet,
    open_wallet,
    pool_status,
    refill_pool,
    trusted_balance_sat,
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
    wallet = open_wallet(node, "club-funding")
    mine_to_wallet(wallet)
    return wallet


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def test_open_wallet_creates_then_loads(node):
    open_wallet(node, "club-reopen")
    assert "club-reopen" in node.call("listwallets")
    node.call("unloadwallet", "club-reopen")
    again = open_wallet(node, "club-reopen")
    assert again.call("getwalletinfo")["walletname"] == "club-reopen"


def test_mined_coins_are_spendable(club):
    # One mature coinbase; regtest halves the subsidy every 150 blocks, and other
    # test modules share this node, so only require a whole coin.
    assert trusted_balance_sat(club) >= 100_000_000


def test_refill_creates_the_pool_without_touching_tickets(club):
    club_key = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    minted = mint_tickets(club, club_key, 3)
    mine(club)
    locked_before = club.call("listlockunspent")

    txid = refill_pool(club, count=4, utxo_sat=10_000)
    assert txid
    tx = club.call("getrawtransaction", txid, True)
    spent = {(i["txid"], i["vout"]) for i in tx["vin"]}
    assert not spent & {(minted.txid, v) for v in range(3)}
    values = sorted(btc_to_sat(o["value"]) for o in tx["vout"])
    assert values.count(10_000) == 4

    status = pool_status(club, count=4, utxo_sat=10_000)
    assert (status.confirmed, status.unconfirmed, status.missing) == (0, 4, 0)
    assert refill_pool(club, count=4, utxo_sat=10_000) is None  # on the way: nothing to add
    mine(club)
    assert pool_status(club, count=4, utxo_sat=10_000).ready
    assert club.call("listlockunspent") == locked_before  # shield lifted


def test_refill_tops_up_and_never_spends_pool_coins(club):
    pool = {
        (c["txid"], c["vout"])
        for c in club.call("listunspent", 1)
        if c.get("label") == FEE_POOL_LABEL
    }
    assert len(pool) >= 4
    txid = refill_pool(club, count=len(pool) + 2, utxo_sat=10_000)
    tx = club.call("getrawtransaction", txid, True)
    assert not pool & {(i["txid"], i["vout"]) for i in tx["vin"]}
    mine(club)
    assert pool_status(club, count=len(pool) + 2, utxo_sat=10_000).ready


def test_a_poor_wallet_is_told_how_much_is_missing(node, club):
    poor = open_wallet(node, "club-poor")
    club.call("sendtoaddress", poor.call("getnewaddress"), 0.0001)
    mine(club)
    with pytest.raises(FundingError, match="need 50000 sat"):
        refill_pool(poor, count=5, utxo_sat=10_000)


def test_cli_against_regtest(regtest, capsys):
    base = [
        "--rpc",
        f"http://127.0.0.1:{regtest.rpc_port}",
        "--user",
        regtest.user,
        "--password",
        regtest.password,
        "--wallet",
        "club-cli",
        "--count",
        "3",
    ]
    assert main([*base, "mine"]) == 0
    assert main([*base, "refill"]) == 0
    txid = capsys.readouterr().out.strip().splitlines()[-1]
    assert len(txid) == 64
    assert main([*base, "address"]) == 0
    assert capsys.readouterr().out.startswith("bcrt1")
    assert main([*base, "status"]) == 0
    assert "havuz: 0/3 onaylı, 3 onay bekliyor (0 eksik)" in capsys.readouterr().out
