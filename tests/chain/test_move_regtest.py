"""CHAIN-07: ticket move PSBTs against a real bitcoind (regtest)."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.move import (
    CHANGE_VOUT,
    TICKET_VOUT,
    MoveError,
    TicketInput,
    build_move_psbt,
    release_move,
)
from campus_tickets_chain.psbt import Psbt, Tx
from campus_tickets_chain.rpc import BitcoinRpc

pytestmark = pytest.mark.regtest

TICKET_SAT = 1000


@pytest.fixture(scope="module")
def wallet(regtest) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="miner",
    )


def new_pubkey(wallet) -> str:
    return wallet.call("getaddressinfo", wallet.call("getnewaddress", "", "bech32"))["pubkey"]


def mine(wallet, blocks=1):
    wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


@pytest.fixture(scope="module")
def keys(wallet):
    return {name: new_pubkey(wallet) for name in ("club", "alice", "bob")}


@pytest.fixture(scope="module")
def minted(wallet, keys):
    result = mint_tickets(wallet, keys["club"], 5)
    mine(wallet)
    return result


@pytest.fixture(scope="module")
def lock_height(wallet) -> int:
    return wallet.call("getblockcount") + 288


def sign_and_send(wallet, move) -> str:
    processed = wallet.call("walletprocesspsbt", move.base64)
    final = wallet.call("finalizepsbt", processed["psbt"])
    assert final["complete"], final
    (accept,) = wallet.call("testmempoolaccept", [final["hex"]])
    assert accept["allowed"], accept
    return wallet.call("sendrawtransaction", final["hex"])


def test_assignment_moves_the_mint_output_to_the_buyer(regtest, wallet, keys, minted, lock_height):
    ticket = TicketInput.mint_output(f"{minted.txid}:0", keys["club"], TICKET_SAT)
    move = build_move_psbt(wallet, ticket, keys["alice"], keys["club"], lock_height)
    assert move.kind == "assignment"
    assert move.new_outpoint_vout == TICKET_VOUT == 0
    assert move.change_vout == CHANGE_VOUT
    assert move.fee_sat > 0
    # The club's other tickets are wallet coins too; none may pay the fee.
    club_script = TicketInput.mint_output(f"{minted.txid}:1", keys["club"], TICKET_SAT)
    for i in range(len(move.psbt.tx.inputs)):
        if i != move.ticket_input_index:
            assert move.psbt.witness_utxo(i).script_pubkey != club_script.script_pubkey
    locked_before = wallet.call("listlockunspent")

    txid = sign_and_send(wallet, move)
    assert txid == move.txid  # known before signing
    mine(wallet)

    alice = TicketScript.from_hex(keys["alice"], keys["club"], lock_height)
    out = regtest.call("gettxout", txid, 0)
    assert Decimal(str(out["value"])) == Decimal("0.00001")
    assert out["scriptPubKey"]["hex"] == alice.script_pubkey.hex()
    assert out["scriptPubKey"]["address"] == alice.address("regtest")
    assert out["scriptPubKey"]["type"] == "witness_v0_scripthash"
    assert regtest.call("gettxout", minted.txid, 0) is None  # mint output spent
    assert regtest.call("gettxout", minted.txid, 1) is not None  # the others are untouched
    tx = Tx.parse(bytes.fromhex(regtest.call("getrawtransaction", txid)))
    assert len(tx.outputs) == 2
    # Shielding the other tickets during funding left none of them locked.
    tickets = {(minted.txid, v) for v in range(1, 5)}  # :0 is this move's own input
    assert not tickets & {(c["txid"], c["vout"]) for c in locked_before}


def test_psbt_fields_for_signers(regtest, wallet, keys, minted, lock_height):
    ticket = TicketInput.mint_output(f"{minted.txid}:1", keys["club"], TICKET_SAT)
    move = build_move_psbt(wallet, ticket, keys["bob"], keys["club"], lock_height)
    try:
        decoded = regtest.call("decodepsbt", move.base64)
        ticket_in = decoded["inputs"][move.ticket_input_index]
        assert ticket_in["witness_utxo"]["scriptPubKey"]["hex"] == ticket.script_pubkey.hex()
        assert Decimal(str(ticket_in["witness_utxo"]["amount"])) == Decimal("0.00001")
        bob = TicketScript.from_hex(keys["bob"], keys["club"], lock_height)
        assert decoded["outputs"][0]["witness_script"]["hex"] == bob.witness_script.hex()
        assert Decimal(str(decoded["fee"])) * 100_000_000 == move.fee_sat
        # Our codec reads and writes Core's PSBT without changing a byte.
        assert Psbt.from_base64(move.base64).to_base64() == move.base64
    finally:
        release_move(wallet, move)


def test_transfer_psbt_from_the_holder_output(regtest, wallet, keys, minted, lock_height):
    alice = TicketScript.from_hex(keys["alice"], keys["club"], lock_height)
    first = build_move_psbt(
        wallet,
        TicketInput.mint_output(f"{minted.txid}:2", keys["club"], TICKET_SAT),
        keys["alice"],
        keys["club"],
        lock_height,
    )
    assigned = sign_and_send(wallet, first)
    mine(wallet)

    held = TicketInput.holder_output(f"{assigned}:0", alice, TICKET_SAT)
    move = build_move_psbt(wallet, held, keys["bob"], keys["club"], lock_height)
    try:
        assert move.kind == "transfer"
        decoded = regtest.call("decodepsbt", move.base64)
        ticket_in = decoded["inputs"][move.ticket_input_index]
        assert ticket_in["witness_script"]["hex"] == alice.witness_script.hex()
        assert ticket_in["witness_utxo"]["scriptPubKey"]["hex"] == alice.script_pubkey.hex()
        bob = TicketScript.from_hex(keys["bob"], keys["club"], lock_height)
        assert decoded["tx"]["vout"][0]["scriptPubKey"]["hex"] == bob.script_pubkey.hex()
        analysis = regtest.call("analyzepsbt", move.base64)
        assert analysis["inputs"][move.ticket_input_index]["has_utxo"]
        assert not analysis["inputs"][move.ticket_input_index]["is_final"]
        # The fee covers the worst-case 2-of-2 witness at the requested rate.
        weight = sum(4 * len(o.serialize()) for o in move.psbt.tx.outputs)
        assert move.fee_sat >= 2 * (weight // 4)
    finally:
        release_move(wallet, move)


def test_fee_inputs_are_locked_until_released(wallet, keys, minted, lock_height):
    ticket = TicketInput.mint_output(f"{minted.txid}:3", keys["club"], TICKET_SAT)
    before = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")}
    move = build_move_psbt(wallet, ticket, keys["bob"], keys["club"], lock_height)
    locked = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")} - before
    fee_inputs = {
        (txin.prevout.txid, txin.prevout.vout)
        for i, txin in enumerate(move.psbt.tx.inputs)
        if i != move.ticket_input_index
    }
    assert fee_inputs and fee_inputs <= locked
    release_move(wallet, move)
    after = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")}
    assert not fee_inputs & after
    assert (minted.txid, 3) not in after  # the ticket coin is free again too


def test_wrong_value_for_the_ticket_input_is_refused(wallet, keys, minted, lock_height):
    before = wallet.call("listlockunspent")
    wrong = TicketInput.mint_output(f"{minted.txid}:4", keys["club"], 2000)
    with pytest.raises(MoveError):
        build_move_psbt(wallet, wrong, keys["bob"], keys["club"], lock_height)
    assert wallet.call("listlockunspent") == before  # nothing left locked


def test_spent_ticket_output_cannot_be_moved_again(wallet, keys, minted, lock_height):
    ticket = TicketInput.mint_output(f"{minted.txid}:0", keys["club"], TICKET_SAT)
    with pytest.raises(MoveError, match="spent"):
        build_move_psbt(wallet, ticket, keys["bob"], keys["club"], lock_height)


def test_unknown_ticket_output(wallet, keys, lock_height):
    ticket = TicketInput.mint_output(f"{'ee' * 32}:0", keys["club"], TICKET_SAT)
    with pytest.raises(MoveError, match="does not exist"):
        build_move_psbt(wallet, ticket, keys["bob"], keys["club"], lock_height)


def test_a_pending_move_blocks_a_second_one(wallet, keys, minted, lock_height):
    """Once a move is in the mempool the ticket output counts as spent."""
    ticket = TicketInput.mint_output(f"{minted.txid}:4", keys["club"], TICKET_SAT)
    sign_and_send(wallet, build_move_psbt(wallet, ticket, keys["bob"], keys["club"], lock_height))
    with pytest.raises(MoveError, match="spent"):
        build_move_psbt(wallet, ticket, keys["alice"], keys["club"], lock_height)
