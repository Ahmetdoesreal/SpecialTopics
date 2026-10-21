"""CHAIN-01: Bitcoin Core (regtest) agrees with our ticket scripts and pays to them."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain import TicketScript, lock_height_for

pytestmark = pytest.mark.regtest

TICKET_OUTPUT_BTC = Decimal("0.00001000")  # 1000 sat, contracts/bitcoin-params.json


def new_pubkey(node) -> str:
    address = node.call("getnewaddress", "", "bech32", wallet="miner")
    return node.call("getaddressinfo", address, wallet="miner")["pubkey"]


@pytest.fixture(scope="module")
def keys(regtest):
    return new_pubkey(regtest), new_pubkey(regtest)


LOCK_HEIGHTS = [1, 16, 17, 255, 1288, 70_000, 499_999_999]


@pytest.mark.parametrize("lock_height", LOCK_HEIGHTS)
def test_core_decodes_the_same_script_and_p2wsh_address(regtest, keys, lock_height):
    ticket = TicketScript.from_hex(*keys, lock_height)
    decoded = regtest.call("decodescript", ticket.witness_script.hex())
    assert decoded["asm"] == ticket.asm()
    segwit = decoded["segwit"]
    assert segwit["type"] == "witness_v0_scripthash"
    assert segwit["hex"] == ticket.script_pubkey.hex()
    assert segwit["address"] == ticket.address("regtest")


def test_core_validates_the_address_as_p2wsh(regtest, keys):
    ticket = TicketScript.from_hex(*keys, lock_height_for(200))
    info = regtest.call("validateaddress", ticket.address("regtest"))
    assert info["isvalid"] and info["isscript"] and info["iswitness"]
    assert info["witness_version"] == 0
    assert info["witness_program"] == ticket.witness_program.hex()
    assert info["scriptPubKey"] == ticket.script_pubkey.hex()


def test_a_1000_sat_ticket_output_can_be_created_and_confirmed(regtest, keys):
    ticket = TicketScript.from_hex(*keys, lock_height_for(regtest.call("getblockcount")))
    txid = regtest.call(
        "sendtoaddress", ticket.address("regtest"), str(TICKET_OUTPUT_BTC), wallet="miner"
    )
    regtest.call("generatetoaddress", 1, regtest.call("getnewaddress", wallet="miner"))
    tx = regtest.call("getrawtransaction", txid, True)
    assert tx["confirmations"] == 1
    (output,) = [o for o in tx["vout"] if o["scriptPubKey"]["hex"] == ticket.script_pubkey.hex()]
    assert Decimal(str(output["value"])) == TICKET_OUTPUT_BTC
    assert output["scriptPubKey"]["address"] == ticket.address("regtest")
    utxo = regtest.call("gettxout", txid, output["n"])
    assert utxo is not None and utxo["confirmations"] == 1


def test_signet_address_differs_only_by_prefix(regtest, keys):
    ticket = TicketScript.from_hex(*keys, 1288)
    regtest_address = ticket.address("regtest")
    assert regtest_address.startswith("bcrt1q") and ticket.address("signet").startswith("tb1q")
    # regtest rejects the signet form: the hrp is part of the checksum.
    assert regtest.call("validateaddress", ticket.address("signet"))["isvalid"] is False
