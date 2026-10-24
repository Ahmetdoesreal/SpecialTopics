"""CHAIN-07 (offline): PSBT codec and the rules a ticket move PSBT must follow."""

from __future__ import annotations

import base64
import hashlib

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.move import (
    MoveError,
    TicketInput,
    build_move_psbt,
    check_move_psbt,
    ticket_input_weight,
)
from campus_tickets_chain.psbt import (
    PSBT_MAGIC,
    SEQUENCE_RBF,
    OutPoint,
    Psbt,
    PsbtError,
    Tx,
    TxIn,
    parse_txout,
)
from campus_tickets_chain.tx import TxOut, p2wpkh_script

# Valid secp256k1 points (generator multiples) so TicketScript accepts them.
CLUB = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
ALICE = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"
BOB = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"
LOCK = 120_000
MINT_TXID = "11" * 32
FEE_TXID = "22" * 32


def alice() -> TicketScript:
    return TicketScript.from_hex(ALICE, CLUB, LOCK)


def bob() -> TicketScript:
    return TicketScript.from_hex(BOB, CLUB, LOCK)


def move_tx(ticket: TicketInput, outputs: list[TxOut], extra_inputs=(FEE_TXID,)) -> Tx:
    inputs = [TxIn(ticket.outpoint)] + [TxIn(OutPoint(t, 1)) for t in extra_inputs]
    return Tx(2, tuple(inputs), tuple(outputs), locktime=500)


def change() -> TxOut:
    # The wallet's own change key: never the club's mint key or a ticket script.
    return TxOut(48_000, p2wpkh_script(bytes.fromhex(BOB)))


# --- Codec -------------------------------------------------------------------------


def test_transaction_round_trip_and_txid():
    tx = Tx(2, (TxIn(OutPoint(MINT_TXID, 3)),), (change(),), locktime=7)
    raw = tx.serialize()
    assert Tx.parse(raw) == tx
    expected = hashlib.sha256(hashlib.sha256(raw).digest()).digest()[::-1].hex()
    assert tx.txid == expected
    # Outpoints are stored little-endian on the wire, shown big-endian.
    assert raw[5:37] == bytes.fromhex(MINT_TXID)[::-1]


def test_witness_transaction_round_trip_keeps_txid_without_witness():
    plain = Tx(2, (TxIn(OutPoint(MINT_TXID, 0)), TxIn(OutPoint(FEE_TXID, 1))), (change(),))
    signed = Tx(plain.version, plain.inputs, plain.outputs, 0, ((b"\x01" * 72, b"\x02" * 33), ()))
    raw = signed.serialize()
    assert raw[4:6] == b"\x00\x01"
    assert Tx.parse(raw) == signed
    assert signed.txid == plain.txid


def test_psbt_round_trip_keeps_unknown_fields():
    ticket = TicketInput.holder_output(f"{MINT_TXID}:0", alice(), 1000)
    psbt = Psbt(move_tx(ticket, [TxOut(1000, bob().script_pubkey), change()]))
    psbt.global_map[b"\xfc\x05hello"] = b"proprietary"
    psbt.inputs[1][b"\x99"] = b"\x01\x02"
    psbt.set_witness_utxo(0, ticket.prevout)
    psbt.set_input_witness_script(0, ticket.witness_script)
    again = Psbt.from_base64(psbt.to_base64())
    assert again.serialize() == psbt.serialize()
    assert again.global_map[b"\xfc\x05hello"] == b"proprietary"
    assert again.inputs[1][b"\x99"] == b"\x01\x02"
    assert again.witness_utxo(0) == ticket.prevout
    assert again.input_witness_script(0) == ticket.witness_script
    assert again.witness_utxo(1) is None and again.fee() is None


def test_fee_is_inputs_minus_outputs():
    ticket = TicketInput.mint_output(f"{MINT_TXID}:0", CLUB, 1000)
    psbt = Psbt(move_tx(ticket, [TxOut(1000, alice().script_pubkey), change()]))
    psbt.set_witness_utxo(0, ticket.prevout)
    psbt.set_witness_utxo(1, TxOut(48_500, p2wpkh_script(bytes.fromhex(BOB))))
    assert psbt.fee() == 500


def raw_psbt(*maps: bytes) -> str:
    return base64.b64encode(PSBT_MAGIC + b"".join(maps)).decode()


def entry(key: bytes, value: bytes) -> bytes:
    return bytes([len(key)]) + key + bytes([len(value)]) + value


UNSIGNED = Tx(2, (TxIn(OutPoint(MINT_TXID, 0)),), (change(),)).serialize()


@pytest.mark.parametrize(
    "data",
    [
        "cHNidP8=" + "AAAA",  # magic only, then junk
        base64.b64encode(b"psbu\xff\x00").decode(),  # bad magic
        raw_psbt(b"\x00"),  # no unsigned tx
        raw_psbt(entry(b"\x00", UNSIGNED), entry(b"\x00", UNSIGNED), b"\x00"),  # duplicate key
        raw_psbt(entry(b"\x00", UNSIGNED) + b"\x00", b"\x00", b"\x00", b"\x99"),  # trailing
        raw_psbt(entry(b"\x00", UNSIGNED) + b"\x00", b"\x00"),  # missing output map
        "not base64!",
    ],
)
def test_malformed_psbts_are_rejected(data):
    with pytest.raises(PsbtError):
        Psbt.from_base64(data)


def test_signed_transactions_cannot_be_wrapped():
    tx = Tx(2, (TxIn(OutPoint(MINT_TXID, 0), script_sig=b"\x51"),), (change(),))
    with pytest.raises(PsbtError):
        Psbt(tx)


def test_non_canonical_compact_sizes_are_rejected():
    out = change().serialize()
    padded = out[:8] + b"\xfd" + len(out[9:]).to_bytes(2, "little") + out[9:]
    with pytest.raises(PsbtError):
        parse_txout(padded)


def test_outpoint_parsing():
    assert str(OutPoint.parse(f"{'AB' * 32}:7")) == f"{'ab' * 32}:7"
    for bad in ["x:1", f"{MINT_TXID}", f"{MINT_TXID}:-1"]:
        with pytest.raises(ValueError):
            OutPoint.parse(bad)
    assert TxIn(OutPoint(MINT_TXID, 0)).sequence == SEQUENCE_RBF


# --- Move rules ---------------------------------------------------------------------


@pytest.fixture(params=["assignment", "transfer"])
def ticket(request) -> TicketInput:
    if request.param == "assignment":
        return TicketInput.mint_output(f"{MINT_TXID}:4", CLUB, 1000)
    return TicketInput.holder_output(f"{MINT_TXID}:0", alice(), 1000)


def test_a_correct_move_passes(ticket):
    psbt = Psbt(move_tx(ticket, [TxOut(1000, bob().script_pubkey), change()]))
    assert check_move_psbt(psbt, ticket, bob()) == 0
    assert TicketInput.kind.fget(ticket) in ("assignment", "transfer")


def test_ticket_input_may_be_anywhere(ticket):
    tx = move_tx(ticket, [TxOut(1000, bob().script_pubkey)])
    swapped = Tx(tx.version, tx.inputs[::-1], tx.outputs, tx.locktime)
    assert check_move_psbt(Psbt(swapped), ticket, bob()) == 1


@pytest.mark.parametrize(
    ("outputs", "message"),
    [
        (lambda: [change(), TxOut(1000, bob().script_pubkey)], "vout 0"),
        (lambda: [TxOut(999, bob().script_pubkey)], "vout 0"),
        (lambda: [TxOut(1000, alice().script_pubkey)], "vout 0"),  # wrong holder
        (lambda: [TxOut(1000, bob().script_pubkey), change(), change()], "unexpected outputs"),
        (
            lambda: [TxOut(1000, bob().script_pubkey), TxOut(5000, bob().script_pubkey)],
            "change",
        ),
    ],
    ids=["ticket not first", "value changed", "wrong script", "extra output", "change to ticket"],
)
def test_bad_outputs_are_refused(ticket, outputs, message):
    psbt = Psbt(move_tx(ticket, outputs()))
    with pytest.raises(MoveError, match=message):
        check_move_psbt(psbt, ticket, bob())


def test_assignment_change_must_not_look_like_a_mint_output():
    ticket = TicketInput.mint_output(f"{MINT_TXID}:4", CLUB, 1000)
    club_change = TxOut(48_000, ticket.script_pubkey)
    psbt = Psbt(move_tx(ticket, [TxOut(1000, bob().script_pubkey), club_change]))
    with pytest.raises(MoveError, match="change"):
        check_move_psbt(psbt, ticket, bob())


def test_missing_or_doubled_ticket_input(ticket):
    other = TicketInput.mint_output(f"{MINT_TXID}:9", CLUB, 1000)
    psbt = Psbt(move_tx(other, [TxOut(1000, bob().script_pubkey)]))
    with pytest.raises(MoveError, match="does not spend"):
        check_move_psbt(psbt, ticket, bob())
    doubled = Tx(
        2, (TxIn(ticket.outpoint), TxIn(ticket.outpoint)), (TxOut(1000, bob().script_pubkey),)
    )
    with pytest.raises(MoveError, match="more than once"):
        check_move_psbt(Psbt(doubled), ticket, bob())


def test_ticket_input_weight_covers_two_signatures():
    script = alice().witness_script
    # 41-byte non-witness part x4, then the witness stack:
    # count, (len + 72) x2, (len + 1) selector, (len + script)
    expected = 41 * 4 + 1 + 73 + 73 + 2 + 1 + len(script)
    assert ticket_input_weight(script) == expected
    assert ticket_input_weight(b"\x00" * 300) == 41 * 4 + 1 + 73 + 73 + 2 + 3 + 300


class FakeWallet:
    def __init__(self, chain="main"):
        self.chain = chain
        self.calls = []

    def call(self, method, *params):
        self.calls.append(method)
        if method == "getblockchaininfo":
            return {"chain": self.chain}
        raise AssertionError(f"unexpected RPC {method}")


def test_refuses_mainnet():
    wallet = FakeWallet("main")
    ticket = TicketInput.mint_output(f"{MINT_TXID}:0", CLUB, 1000)
    with pytest.raises(MoveError, match="regtest or signet"):
        build_move_psbt(wallet, ticket, ALICE, CLUB, LOCK)
    assert wallet.calls == ["getblockchaininfo"]


def test_refuses_a_witness_script_that_is_not_the_input_script():
    wallet = FakeWallet("regtest")
    forged = TicketInput(OutPoint(MINT_TXID, 0), 1000, alice().script_pubkey, bob().witness_script)
    with pytest.raises(MoveError, match="witness script"):
        build_move_psbt(wallet, forged, BOB, CLUB, LOCK)
    assert wallet.calls == []


def test_refuses_dust_and_bad_keys():
    wallet = FakeWallet("regtest")
    with pytest.raises(ValueError, match="dust"):
        build_move_psbt(
            wallet, TicketInput.mint_output(f"{MINT_TXID}:0", CLUB, 329), ALICE, CLUB, LOCK
        )
    with pytest.raises(ValueError):
        build_move_psbt(
            wallet, TicketInput.mint_output(f"{MINT_TXID}:0", CLUB, 1000), CLUB, CLUB, LOCK
        )
    assert wallet.calls == []
