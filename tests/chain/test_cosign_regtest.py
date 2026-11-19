"""CHAIN-08: club co-signature, fee inputs, finalize and broadcast on regtest."""

from __future__ import annotations

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.club_signer import ClubSigner, SignerError
from campus_tickets_chain.cosign import CosignError, add_fee_inputs, cosign_move
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.move import TicketInput, build_move_psbt, release_move
from campus_tickets_chain.psbt import Psbt, Tx, TxIn
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.witness import add_partial_signature
from spending import new_key, pub, sign

pytestmark = pytest.mark.regtest

VALUE = 1000


@pytest.fixture(scope="module")
def club(regtest) -> BitcoinRpc:
    regtest.call("createwallet", "cosign-club")
    wallet = BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="cosign-club",
    )
    regtest.call("sendtoaddress", wallet.call("getnewaddress"), 2, wallet="miner")
    mine(regtest)
    return wallet


def mine(node, blocks=1):
    node.call("generatetoaddress", blocks, node.call("getnewaddress", wallet="miner"))


@pytest.fixture(scope="module")
def club_key(club) -> str:
    return club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]


@pytest.fixture(scope="module")
def signer(club, club_key) -> ClubSigner:
    return ClubSigner.from_wallet(club, club_key, network="regtest")


def assigned_ticket(regtest, club, club_key, holder):
    """Mint one ticket and assign it to ``holder`` (club wallet signs alone)."""
    minted = mint_tickets(club, club_key, 1, fee_rate_sat_vb=1)
    mine(regtest)
    lock = regtest.call("getblockcount") + 500
    move = build_move_psbt(
        club,
        TicketInput.mint_output(f"{minted.txid}:{minted.ticket_vouts[0]}", club_key, VALUE),
        pub(holder).hex(),
        club_key,
        lock,
        fee_rate_sat_vb=1,
    )
    result = cosign_move(
        club,
        move.psbt,
        TicketInput.mint_output(f"{minted.txid}:{minted.ticket_vouts[0]}", club_key, VALUE),
        move.new_script,
        None,
    )
    mine(regtest)
    script = TicketScript.from_hex(pub(holder).hex(), club_key, lock)
    return TicketInput.holder_output(result.ticket_outpoint, script, VALUE), script


def holder_signs(move_psbt: Psbt, index: int, holder, script: TicketScript) -> None:
    digest = ticket_sighash(move_psbt.tx, index, script, VALUE)
    add_partial_signature(move_psbt, index, script.holder_pubkey, sign(holder, digest))


def test_signer_comes_from_the_wallet(signer, club_key):
    assert signer.pubkey.hex() == club_key
    assert repr(signer) == f"ClubSigner(pubkey={club_key})"  # the secret is never printed


def test_signer_refuses_a_key_the_wallet_does_not_hold(club):
    with pytest.raises(SignerError):
        ClubSigner.from_wallet(club, pub(new_key()).hex(), network="regtest")


def test_assignment_then_transfer_confirms(regtest, club, club_key, signer):
    alice, bob = new_key(), new_key()
    ticket, current = assigned_ticket(regtest, club, club_key, alice)
    move = build_move_psbt(
        club, ticket, pub(bob).hex(), club_key, current.lock_height, fee_rate_sat_vb=1
    )
    holder_signs(move.psbt, move.ticket_input_index, alice, current)
    result = cosign_move(
        club, move.psbt.to_base64(), ticket, move.new_script, signer, current=current
    )
    assert result.broadcast and result.txid == move.txid
    mine(regtest)
    out = regtest.call("gettxout", result.txid, 0)
    assert out["scriptPubKey"]["hex"] == move.new_script.script_pubkey.hex()
    assert regtest.call("gettxout", ticket.outpoint.txid, ticket.outpoint.vout) is None
    witness = Tx.parse(bytes.fromhex(result.hex)).witnesses[move.ticket_input_index]
    assert witness[2] == b"\x01" and witness[-1] == current.witness_script  # cooperative path


def test_fee_inputs_added_to_a_fee_less_move(regtest, club, club_key, signer):
    alice, bob = new_key(), new_key()
    ticket, current = assigned_ticket(regtest, club, club_key, alice)
    new_script = TicketScript.from_hex(pub(bob).hex(), club_key, current.lock_height)
    bare = Psbt(
        Tx(
            2,
            (TxIn(ticket.outpoint),),
            (ticket.prevout.__class__(VALUE, new_script.script_pubkey),),
        )
    )
    bare.set_witness_utxo(0, ticket.prevout)
    funded = add_fee_inputs(club, bare, ticket, new_script, fee_rate_sat_vb=1)
    assert len(funded.psbt.tx.inputs) >= 2 and funded.change_vout == 1
    holder_signs(funded.psbt, funded.ticket_input_index, alice, current)
    result = cosign_move(
        club, funded.psbt, ticket, new_script, signer, current=current, broadcast=False
    )
    assert not result.broadcast and result.fee_sat == funded.fee_sat
    release_move(club, funded)


def test_refusals_leave_nothing_broadcast(regtest, club, club_key, signer):
    alice, bob, mallory = new_key(), new_key(), new_key()
    ticket, current = assigned_ticket(regtest, club, club_key, alice)
    move = build_move_psbt(
        club, ticket, pub(bob).hex(), club_key, current.lock_height, fee_rate_sat_vb=1
    )
    i = move.ticket_input_index

    with pytest.raises(CosignError) as missing:
        cosign_move(club, move.psbt.to_base64(), ticket, move.new_script, signer, current=current)
    assert missing.value.code == "holder_signature_missing"

    wrong = Psbt.from_base64(move.base64)
    digest = ticket_sighash(wrong.tx, i, current, VALUE)
    wrong.inputs[i][bytes([0x02]) + current.holder_pubkey] = sign(mallory, digest)
    with pytest.raises(CosignError) as bad:
        cosign_move(club, wrong, ticket, move.new_script, signer, current=current)
    assert bad.value.code == "bad_holder_signature"

    redirected = TicketScript.from_hex(pub(mallory).hex(), club_key, current.lock_height)
    signed = Psbt.from_base64(move.base64)
    holder_signs(signed, i, alice, current)
    with pytest.raises(CosignError) as other:
        cosign_move(club, signed, ticket, redirected, signer, current=current)
    assert other.value.code == "not_this_move"

    with pytest.raises(CosignError) as fee:
        cosign_move(club, signed, ticket, move.new_script, signer, current=current, max_fee_sat=1)
    assert fee.value.code == "fee_too_high"

    with pytest.raises(CosignError) as already:
        add_fee_inputs(club, signed, ticket, move.new_script)
    assert already.value.code == "already_signed"

    assert regtest.call("gettxout", ticket.outpoint.txid, ticket.outpoint.vout) is not None
    release_move(club, move)
