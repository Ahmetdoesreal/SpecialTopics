"""CHAIN-14: replacing a lost ticket's output on regtest."""

from __future__ import annotations

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.reissue import ReissueError, reissue_ticket
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.tx import p2wpkh_script

pytestmark = pytest.mark.regtest


@pytest.fixture(scope="module")
def wallet(regtest) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="miner",
    )


def new_pubkey(regtest, wallet_name):
    address = regtest.call("getnewaddress", "", "bech32", wallet=wallet_name)
    return regtest.call("getaddressinfo", address, wallet=wallet_name)["pubkey"]


@pytest.fixture(scope="module")
def keys(regtest):
    """Club and (lost) holder keys from wallets other than the miner's."""
    regtest.call("createwallet", "reissue-club")
    regtest.call("createwallet", "reissue-holder")
    return new_pubkey(regtest, "reissue-club"), new_pubkey(regtest, "reissue-holder")


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


@pytest.fixture
def assigned(regtest, wallet, keys):
    """An assigned ticket output: 1000 sat in the holder + club P2WSH."""
    club, holder = keys
    height = regtest.call("getblockcount")
    script = TicketScript.from_hex(holder, club, height + 500)
    txid = wallet.call("sendtoaddress", script.address("regtest"), "0.00001")
    vout = next(
        o["n"]
        for o in regtest.call("getrawtransaction", txid, True)["vout"]
        if o["scriptPubKey"]["hex"] == script.script_pubkey.hex()
    )
    mine(wallet)
    return f"{txid}:{vout}", script


def test_reissue_mints_one_fresh_club_output(regtest, wallet, keys, assigned):
    club, _ = keys
    voided, script = assigned
    result = reissue_ticket(wallet, club, voided, script_pubkey_hex=script.script_pubkey.hex())
    assert result.as_dict() == {
        "replacement_txid": result.replacement_txid,
        "replacement_vout": 0,
        "voided_outpoint": voided,
    }
    assert result.replacement_txid in wallet.call("getrawmempool")
    mine(wallet)
    out = regtest.call("gettxout", result.replacement_txid, 0)
    assert out["value"] == pytest.approx(0.00001)
    assert out["scriptPubKey"]["hex"] == p2wpkh_script(bytes.fromhex(club)).hex()
    # The old output is untouched: voiding is a record, not a spend.
    txid, vout = voided.split(":")
    assert regtest.call("gettxout", txid, int(vout)) is not None


def test_dry_run_returns_the_result_without_broadcasting(regtest, wallet, keys, assigned):
    club, _ = keys
    voided, _ = assigned
    result = reissue_ticket(wallet, club, voided, broadcast=False)
    assert not result.broadcast
    assert result.replacement_txid not in wallet.call("getrawmempool")
    assert wallet.call("listlockunspent") == []


def test_a_spent_output_is_not_reissued(regtest, wallet, keys):
    club, _ = keys
    # A club-key output that the club wallet then spends (e.g. a ticket that moved on).
    address = regtest.call("getnewaddress", "", "bech32", wallet="reissue-club")
    txid = wallet.call("sendtoaddress", address, "0.00001")
    mine(wallet)
    vout = next(
        o["n"]
        for o in regtest.call("getrawtransaction", txid, True)["vout"]
        if o["scriptPubKey"].get("address") == address
    )
    regtest.call("sendall", [wallet.call("getnewaddress")], None, "unset", 1, wallet="reissue-club")
    with pytest.raises(ReissueError) as caught:
        reissue_ticket(wallet, club, f"{txid}:{vout}")  # the spend is still in the mempool
    assert caught.value.code == "output_spent"
    mine(wallet)


def test_a_wrong_script_is_refused(wallet, keys, assigned):
    club, holder = keys
    voided, _ = assigned
    with pytest.raises(ReissueError) as caught:
        reissue_ticket(
            wallet,
            club,
            voided,
            script_pubkey_hex=TicketScript.from_hex(holder, club, 999_999).script_pubkey.hex(),
        )
    assert caught.value.code == "script_mismatch"
