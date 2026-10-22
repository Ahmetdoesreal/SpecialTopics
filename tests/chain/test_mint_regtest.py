"""CHAIN-04: minting on a real bitcoind (regtest)."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain import TicketScript, decode_segwit_v0
from campus_tickets_chain.mint import MintError, mint_tickets
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_chain.tx import hash160, p2wpkh_script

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
def club_pubkey(wallet) -> str:
    return wallet.call("getaddressinfo", wallet.call("getnewaddress", "", "bech32"))["pubkey"]


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def test_mints_300_tickets_in_one_transaction(regtest, wallet, club_pubkey):
    result = mint_tickets(wallet, club_pubkey, 300)
    assert result.broadcast and result.ticket_vouts == tuple(range(300))
    assert result.change_vout == 300
    assert result.txid in wallet.call("getrawmempool")
    mine(wallet)

    tx = regtest.call("getrawtransaction", result.txid, True)
    assert tx["confirmations"] == 1
    script = p2wpkh_script(bytes.fromhex(club_pubkey)).hex()
    for vout in (0, 1, 150, 299):
        out = regtest.call("gettxout", result.txid, vout)
        assert out["value"] == pytest.approx(0.00001)
        assert out["scriptPubKey"]["hex"] == script
        assert out["scriptPubKey"]["type"] == "witness_v0_keyhash"
        program = decode_segwit_v0("regtest", out["scriptPubKey"]["address"])
        assert program == hash160(bytes.fromhex(club_pubkey))
    assert all(o["scriptPubKey"]["hex"] == script for o in tx["vout"][:300])
    assert tx["vout"][300]["scriptPubKey"]["hex"] != script


def test_fee_follows_the_requested_rate(regtest, wallet, club_pubkey):
    result = mint_tickets(wallet, club_pubkey, 10, fee_rate_sat_vb=5)
    vsize = regtest.call("decoderawtransaction", result.hex)["vsize"]
    assert result.fee_sat == pytest.approx(5 * vsize, abs=5)
    mine(wallet)


def test_dry_run_does_not_broadcast_or_lock_coins(regtest, wallet, club_pubkey):
    result = mint_tickets(wallet, club_pubkey, 3, broadcast=False)
    assert not result.broadcast
    assert result.txid not in wallet.call("getrawmempool")
    assert wallet.call("listlockunspent") == []
    accept = regtest.call("testmempoolaccept", [result.hex])[0]
    assert accept["allowed"] is True


@pytest.mark.parametrize(
    ("script", "limit"),
    [
        ("p2wpkh", 294),
        ("p2wsh", 330),
    ],
)
def test_contract_dust_limits_match_node_policy(regtest, wallet, club_pubkey, script, limit):
    if script == "p2wpkh":
        script_pubkey = p2wpkh_script(bytes.fromhex(club_pubkey))
    else:
        holder = wallet.call("getaddressinfo", wallet.call("getnewaddress", "", "bech32"))["pubkey"]
        script_pubkey = TicketScript.from_hex(holder, club_pubkey, 1288).script_pubkey

    address = regtest.call("decodescript", script_pubkey.hex())["address"]

    def accepted(value: int):
        # The wallet will not fund dust outputs itself, so build the tx by hand.
        utxo = next(u for u in wallet.call("listunspent", 1) if u["amount"] >= 1)
        change = utxo["amount"] - Decimal(value) / Decimal(10**8) - Decimal("0.0001")
        raw = wallet.call(
            "createrawtransaction",
            [{"txid": utxo["txid"], "vout": utxo["vout"]}],
            [{address: Decimal(value) / Decimal(10**8)}, {wallet.call("getnewaddress"): change}],
        )
        signed = wallet.call("signrawtransactionwithwallet", raw)
        assert signed["complete"]
        return regtest.call("testmempoolaccept", [signed["hex"]])[0]

    below = accepted(limit - 1)
    assert below["allowed"] is False and below["reject-reason"] == "dust"
    assert accepted(limit)["allowed"] is True


def test_empty_wallet_fails_without_locking_anything(regtest, club_pubkey):
    regtest.call("createwallet", "empty")
    empty = BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="empty",
    )
    with pytest.raises(RpcError, match="Insufficient funds"):
        mint_tickets(empty, club_pubkey, 5)
    assert empty.call("listlockunspent") == []


def test_wrong_outputs_are_caught_before_broadcast(wallet, club_pubkey, monkeypatch):
    real_call = wallet.call

    def tampered(method, *params):
        result = real_call(method, *params)
        if method == "decoderawtransaction" and len(result["vout"]) > 2:
            result["vout"][1]["value"] = Decimal("0.00002")
        return result

    monkeypatch.setattr(wallet, "call", tampered)
    with pytest.raises(MintError, match="output 1"):
        mint_tickets(wallet, club_pubkey, 3)
    monkeypatch.undo()
    assert wallet.call("listlockunspent") == []
