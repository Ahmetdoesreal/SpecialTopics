"""WALLET-14: the wallet's own souvenir spend (bitcoinjs) passes the API's checks."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from campus_tickets_api.tickets.souvenir import SouvenirRefusal, check_spend_tx, status
from campus_tickets_chain.psbt import Tx

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[1] / "wallet" / "fixtures" / "souvenir_tx.json").read_text()
)
ST = FIXTURE["status"]
TICKET = {
    "id": ST["ticket_id"],
    "outpoint": ST["outpoint"],
    "holder_pubkey": ST["holder_pubkey"],
    "lock_height": ST["lock_height"],
}


def test_the_api_gives_the_wallet_the_same_script():
    assert status(TICKET, FIXTURE["club_pubkey"], ST["tip_height"]) == {**ST}


def test_the_wallets_spend_is_accepted():
    tx = check_spend_tx(FIXTURE["hex"], TICKET, FIXTURE["club_pubkey"], ST["tip_height"])
    assert tx.txid == FIXTURE["txid"]
    assert tx.outputs[0].value == FIXTURE["valueSat"]
    assert 1000 - FIXTURE["valueSat"] == FIXTURE["feeSat"]


def test_the_wallets_spend_needs_the_tip_it_was_built_for():
    with pytest.raises(SouvenirRefusal) as caught:
        check_spend_tx(FIXTURE["hex"], TICKET, FIXTURE["club_pubkey"], ST["tip_height"] - 1)
    assert caught.value.code == "bad_locktime"


def test_another_club_key_is_another_script():
    other_club = "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c"
    with pytest.raises(SouvenirRefusal) as caught:
        check_spend_tx(FIXTURE["hex"], TICKET, other_club, ST["tip_height"])
    assert caught.value.code == "not_holder_only"


def test_fixture_parses_as_segwit():
    assert Tx.parse(bytes.fromhex(FIXTURE["hex"])).witnesses[0][1] == b""
