"""CHAIN-05: 300 ticket outputs with an estimated fee, split mints and dust, on regtest.

Signet behaves the same way (same policy, no fee data on a quiet node); see
services/chain/README.md for running the estimate against a signet node.
"""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.mint import MintError
from campus_tickets_chain.mint_fees import (
    btc_per_kvb_to_sat_per_vb,
    estimate_fee_rate,
    estimate_mint_vsize,
    mint_event,
)
from campus_tickets_chain.rpc import BitcoinRpc

pytestmark = pytest.mark.regtest


@pytest.fixture(scope="module")
def wallet(regtest) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="miner",
    )


@pytest.fixture(scope="module")
def club_pubkey(regtest) -> str:
    """A key of a separate wallet: the minted outputs must not become the miner's coins,
    or later tests' coin selection would spend hundreds of 1000-sat ticket outputs."""
    regtest.call("createwallet", "fees-club")
    address = regtest.call("getnewaddress", "", "bech32", wallet="fees-club")
    return regtest.call("getaddressinfo", address, wallet="fees-club")["pubkey"]


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def test_a_quiet_node_has_no_estimate_so_the_fallback_is_used(wallet):
    rate = estimate_fee_rate(wallet)
    assert rate.source == "fallback"
    floor = btc_per_kvb_to_sat_per_vb(wallet.call("getmempoolinfo")["minrelaytxfee"])
    assert rate.sat_per_vb >= floor
    assert rate.floor_sat_per_vb >= floor


def test_300_tickets_in_one_transaction_match_the_estimate(regtest, wallet, club_pubkey):
    minted = mint_event(wallet, club_pubkey, 300)
    (result,) = minted.results
    assert minted.cost.batches == (300,)
    assert result.ticket_vouts == tuple(range(300))
    decoded = regtest.call("decoderawtransaction", result.hex)
    inputs = len(decoded["vin"])
    estimate = estimate_mint_vsize(300, inputs=inputs, change=result.change_vout is not None)
    # The estimate assumes 72-byte signatures; real ones are 71-72 bytes.
    assert 0 <= estimate - decoded["vsize"] <= inputs
    assert result.fee_sat == pytest.approx(
        float(minted.fee_rate.sat_per_vb) * decoded["vsize"], abs=3
    )
    assert decoded["weight"] < 400_000
    mine(wallet)
    assert regtest.call("getrawtransaction", result.txid, True)["confirmations"] == 1


def test_an_explicit_rate_is_used_as_given(regtest, wallet, club_pubkey):
    minted = mint_event(wallet, club_pubkey, 20, fee_rate=Decimal("3.5"))
    (result,) = minted.results
    assert minted.fee_rate.source == "explicit"
    vsize = regtest.call("decoderawtransaction", result.hex)["vsize"]
    assert result.fee_sat == pytest.approx(3.5 * vsize, abs=4)
    mine(wallet)


def test_a_split_mint_puts_every_ticket_on_chain_in_order(regtest, wallet, club_pubkey):
    minted = mint_event(wallet, club_pubkey, 300, max_outputs_per_tx=120)
    assert minted.cost.batches == (100, 100, 100)
    assert [len(r.ticket_vouts) for r in minted.results] == [100, 100, 100]
    assert len({r.txid for r in minted.results}) == 3
    mempool = set(wallet.call("getrawmempool"))
    assert {r.txid for r in minted.results} <= mempool
    outpoints = minted.outpoints
    assert len(outpoints) == len(set(outpoints)) == 300
    assert outpoints[0] == (minted.results[0].txid, 0)
    assert outpoints[100] == (minted.results[1].txid, 0)
    mine(wallet)
    for txid, vout in (outpoints[0], outpoints[150], outpoints[299]):
        assert regtest.call("gettxout", txid, vout)["value"] == pytest.approx(0.00001)


def test_dust_ticket_outputs_never_reach_the_node(wallet, club_pubkey):
    with pytest.raises(ValueError, match="dust"):
        mint_event(wallet, club_pubkey, 5, value_sat=293, fee_rate=Decimal(1))
    assert wallet.call("listlockunspent") == []


def test_the_smallest_non_dust_ticket_is_relayed(regtest, wallet, club_pubkey):
    minted = mint_event(wallet, club_pubkey, 5, value_sat=294, fee_rate=Decimal(1), broadcast=False)
    (result,) = minted.results
    (accepted,) = regtest.call("testmempoolaccept", [result.hex])
    assert accepted["allowed"], accepted
    assert wallet.call("listlockunspent") == []


def test_not_enough_coins_is_reported_before_funding(regtest, club_pubkey):
    regtest.call("createwallet", "poor-club")
    poor = BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="poor-club",
    )
    with pytest.raises(MintError, match="has 0 sat; minting 300 tickets needs about"):
        mint_event(poor, club_pubkey, 300, fee_rate=Decimal(1))
