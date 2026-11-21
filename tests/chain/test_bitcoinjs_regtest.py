"""CHAIN-09: a transfer signed by the wallet's bitcoinjs code confirms on regtest.

services/chain builds the move PSBT from the club wallet (CHAIN-07), the wallet
code signs it in node (WALLET-11), and cosign_move adds the club's signature,
finalizes and broadcasts it (CHAIN-08). A PSBT the wallet altered is refused.
"""

from __future__ import annotations

import pytest
from bitcoinjs_fixture import node, sign_with_bitcoinjs
from campus_tickets_chain import TicketScript
from campus_tickets_chain.club_signer import ClubSigner
from campus_tickets_chain.cosign import CosignError, cosign_move
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.move import TicketInput, build_move_psbt, release_move
from campus_tickets_chain.psbt import PSBT_IN_PARTIAL_SIG, Psbt
from campus_tickets_chain.rpc import BitcoinRpc
from spending import mine, new_key, pub

pytestmark = [
    pytest.mark.regtest,
    pytest.mark.skipif(node() is None, reason="node not found"),
]
VALUE = 1000


@pytest.fixture(scope="module")
def club(regtest) -> BitcoinRpc:
    regtest.call("createwallet", "bitcoinjs-club")
    wallet = BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="bitcoinjs-club",
    )
    regtest.call("sendtoaddress", wallet.call("getnewaddress"), 2, wallet="miner")
    mine(regtest)
    return wallet


@pytest.fixture(scope="module")
def club_key(club) -> str:
    return club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]


@pytest.fixture(scope="module")
def signer(club, club_key) -> ClubSigner:
    return ClubSigner.from_wallet(club, club_key, network="regtest")


def assigned(regtest, club, club_key, holder_pubkey: str):
    minted = mint_tickets(club, club_key, 1, fee_rate_sat_vb=1)
    mine(regtest)
    outpoint = f"{minted.txid}:{minted.ticket_vouts[0]}"
    lock = regtest.call("getblockcount") + 500
    mint_out = TicketInput.mint_output(outpoint, club_key, VALUE)
    move = build_move_psbt(club, mint_out, holder_pubkey, club_key, lock, fee_rate_sat_vb=1)
    result = cosign_move(club, move.psbt, mint_out, move.new_script, None)
    mine(regtest)
    script = TicketScript.from_hex(holder_pubkey, club_key, lock)
    return TicketInput.holder_output(result.ticket_outpoint, script, VALUE), script


def bitcoinjs_sign(move, ticket, holder, lock, to_pubkey) -> str:
    result = sign_with_bitcoinjs(
        move.base64,
        to_pubkey=to_pubkey,
        txid=move.txid,
        outpoint=str(ticket.outpoint),
        lock_height=lock,
        secret=holder.to_string(),
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def test_a_bitcoinjs_signed_transfer_confirms(regtest, club, club_key, signer):
    alice, bob = new_key(), new_key()
    ticket, current = assigned(regtest, club, club_key, pub(alice).hex())
    move = build_move_psbt(
        club, ticket, pub(bob).hex(), club_key, current.lock_height, fee_rate_sat_vb=1
    )
    signed = bitcoinjs_sign(move, ticket, alice, current.lock_height, pub(bob).hex())
    result = cosign_move(club, signed, ticket, move.new_script, signer, current=current)
    assert result.broadcast and result.txid == move.txid
    mine(regtest)
    assert regtest.call("getrawtransaction", result.txid, True)["confirmations"] >= 1
    out = regtest.call("gettxout", result.txid, 0, True)
    assert out["scriptPubKey"]["hex"] == move.new_script.script_pubkey.hex()


def test_a_bitcoinjs_signature_on_an_altered_psbt_is_refused(regtest, club, club_key, signer):
    alice, bob, mallory = new_key(), new_key(), new_key()
    ticket, current = assigned(regtest, club, club_key, pub(alice).hex())
    move = build_move_psbt(
        club, ticket, pub(bob).hex(), club_key, current.lock_height, fee_rate_sat_vb=1
    )
    signed = Psbt.from_base64(
        bitcoinjs_sign(move, ticket, alice, current.lock_height, pub(bob).hex())
    )
    # Move Alice's valid signature onto a PSBT that pays Mallory instead.
    release_move(club, move)  # free the fee coin for the altered PSBT
    other = build_move_psbt(
        club, ticket, pub(mallory).hex(), club_key, current.lock_height, fee_rate_sat_vb=1
    )
    key = bytes([PSBT_IN_PARTIAL_SIG]) + current.holder_pubkey
    other.psbt.inputs[other.ticket_input_index][key] = signed.inputs[move.ticket_input_index][key]
    with pytest.raises(CosignError) as refused:
        cosign_move(club, other.psbt, ticket, other.new_script, signer, current=current)
    assert refused.value.code == "bad_holder_signature"
    release_move(club, other)
