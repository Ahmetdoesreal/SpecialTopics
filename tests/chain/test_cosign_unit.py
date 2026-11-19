"""CHAIN-08 without a node: the club signer and the PSBT checks."""

from __future__ import annotations

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.club_signer import (
    ClubSigner,
    SignerError,
    derive_private_key,
    master_fingerprint,
    verify_signature,
)
from campus_tickets_chain.cosign import CosignError, check_move, cosign_move
from campus_tickets_chain.move import TicketInput
from campus_tickets_chain.psbt import OutPoint, Psbt, Tx, TxIn
from campus_tickets_chain.sighash import check_signature, signature_values
from campus_tickets_chain.tx import TxOut
from coincurve import PrivateKey

SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
# BIP32 test vector 1 (seed 000102030405060708090a0b0c0d0e0f)
TV1 = (
    "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPP"
    "qjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"
)
H = 0x80000000


@pytest.mark.parametrize(
    ("path", "secret"),
    [
        ([H], "edb2e14f9ee77d26dd93b4ecede8d16ed408ce149b6cd80b0715a2d911a0afea"),
        ([H, 1], "3c6cb8d0f6a264c91ea8b5030fadaa8e538b020f0a387421a12de9319dc93368"),
        ([H, 1, H + 2, 2], "0f479245fb19a38a1954c5c7c0ebab2f9bdfd96a17563ef28a6a4b1a2a764ef4"),
    ],
)
def test_bip32_vector_1(path, secret):
    assert derive_private_key(TV1, path).hex() == secret


def test_master_fingerprint_and_bad_keys():
    assert master_fingerprint(TV1) == "3442193e"
    with pytest.raises(SignerError):
        derive_private_key(TV1[:-1] + "j", [0])  # checksum
    with pytest.raises(SignerError):
        derive_private_key("not0base58", [0])


def test_signer_signs_low_s_sighash_all_and_verifies():
    signer = ClubSigner.from_secret("11" * 32)
    digest = bytes(range(32))
    sig = signer.sign(digest)
    assert check_signature(sig) == sig and sig[-1] == 0x01
    _, s = signature_values(sig)
    assert s <= SECP256K1_N // 2
    assert verify_signature(signer.pubkey, digest, sig)
    assert not verify_signature(signer.pubkey, bytes(32), sig)
    assert not verify_signature(signer.pubkey, digest, sig[:-1] + b"\x02")  # not SIGHASH_ALL
    assert not verify_signature(signer.pubkey, digest, b"\x30\x00\x01")
    with pytest.raises(ValueError):
        signer.sign(b"short")


def test_signer_checks_the_expected_key():
    pubkey = PrivateKey(bytes.fromhex("11" * 32)).public_key.format().hex()
    assert ClubSigner.from_secret("11" * 32, expected_pubkey=pubkey).pubkey.hex() == pubkey
    with pytest.raises(SignerError):
        ClubSigner.from_secret("22" * 32, expected_pubkey=pubkey)
    with pytest.raises(SignerError):
        ClubSigner.from_secret("zz")
    assert "11" * 32 not in repr(ClubSigner.from_secret("11" * 32))


# --- PSBT checks -------------------------------------------------------------------

HOLDER = PrivateKey(bytes.fromhex("33" * 32)).public_key.format().hex()
NEXT = PrivateKey(bytes.fromhex("44" * 32)).public_key.format().hex()
CLUB = PrivateKey(bytes.fromhex("11" * 32)).public_key.format().hex()
CURRENT = TicketScript.from_hex(HOLDER, CLUB, 500)
NEW = TicketScript.from_hex(NEXT, CLUB, 500)
TICKET = TicketInput.holder_output(f"{'aa' * 32}:0", CURRENT, 1000)
FEE_IN = TxOut(50_000, bytes.fromhex("0014" + "55" * 20))


def move(outputs=None, utxo=TICKET.prevout) -> Psbt:
    tx = Tx(
        2,
        (TxIn(TICKET.outpoint), TxIn(OutPoint("bb" * 32, 1))),
        outputs or (TxOut(1000, NEW.script_pubkey), TxOut(49_500, FEE_IN.script_pubkey)),
    )
    psbt = Psbt(tx)
    psbt.set_witness_utxo(0, utxo)
    psbt.set_witness_utxo(1, FEE_IN)
    return psbt


class NoNode:
    def call(self, method, *params):
        if method == "getblockchaininfo":
            return {"chain": "regtest"}
        raise AssertionError(f"no node call expected, got {method}")


def test_check_move_accepts_the_built_move():
    assert check_move(move(), TICKET, NEW, CURRENT) == 0


@pytest.mark.parametrize(
    "psbt",
    [
        move(outputs=(TxOut(999, NEW.script_pubkey), TxOut(49_501, FEE_IN.script_pubkey))),
        move(outputs=(TxOut(1000, CURRENT.script_pubkey),)),
        move(utxo=TxOut(1000, NEW.script_pubkey)),
    ],
    ids=["value", "destination", "witness-utxo"],
)
def test_check_move_refuses_changed_moves(psbt):
    with pytest.raises(CosignError) as error:
        check_move(psbt, TICKET, NEW, CURRENT)
    assert error.value.code == "not_this_move"


def test_transfer_needs_the_current_script_and_the_club_key():
    with pytest.raises(CosignError):
        check_move(move(), TICKET, NEW, None)
    with pytest.raises(CosignError) as wrong:
        cosign_move(
            NoNode(), move(), TICKET, NEW, ClubSigner.from_secret("22" * 32), current=CURRENT
        )
    assert wrong.value.code == "wrong_club_key"


def test_garbage_is_invalid_psbt():
    with pytest.raises(CosignError) as error:
        cosign_move(NoNode(), "bm90IGEgcHNidA==", TICKET, NEW, None, current=CURRENT)
    assert error.value.code == "invalid_psbt"
