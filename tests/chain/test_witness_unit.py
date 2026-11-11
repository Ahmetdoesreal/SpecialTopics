"""CHAIN-02: BIP143 digest, signature checks and the two ticket witness stacks."""

from __future__ import annotations

import pytest
from campus_tickets_chain.psbt import (
    PSBT_IN_FINAL_SCRIPTWITNESS,
    PSBT_IN_SIGHASH_TYPE,
    PSBT_IN_WITNESS_UTXO,
    SEQUENCE_FINAL,
    SEQUENCE_RBF,
    OutPoint,
    Psbt,
    Tx,
    TxIn,
)
from campus_tickets_chain.sighash import (
    SECP256K1_N,
    SignatureError,
    bip143_sighash,
    check_signature,
    der_signature,
    signature_values,
    ticket_sighash,
)
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut
from campus_tickets_chain.witness import (
    COOPERATIVE,
    HOLDER_ONLY,
    WitnessError,
    add_partial_signature,
    check_spend,
    cooperative_witness,
    decode_witness,
    encode_witness,
    extract_transaction,
    finalize_ticket_input,
    holder_only_witness,
    ticket_witness,
    witness_path,
)
from ecdsa import SECP256k1, SigningKey, VerifyingKey
from ecdsa.util import sigdecode_der, sigencode_der, sigencode_der_canonize

HOLDER = SigningKey.from_secret_exponent(0x1111, curve=SECP256k1)
CLUB = SigningKey.from_secret_exponent(0x2222, curve=SECP256k1)
LOCK = 1288
VALUE = 1000


def pub(key: SigningKey) -> bytes:
    return key.get_verifying_key().to_string("compressed")


SCRIPT = TicketScript(pub(HOLDER), pub(CLUB), LOCK)


def spend_tx(*, locktime: int = 0, sequence: int = SEQUENCE_RBF, extra_input: bool = False) -> Tx:
    inputs = [TxIn(OutPoint("ab" * 32, 1), b"", sequence)]
    if extra_input:
        inputs.append(TxIn(OutPoint("cd" * 32, 0), b"", SEQUENCE_RBF))
    return Tx(2, tuple(inputs), (TxOut(800, b"\x00\x14" + b"\x11" * 20),), locktime)


def sign(key: SigningKey, digest: bytes, *, canonical: bool = True) -> bytes:
    encode = sigencode_der_canonize if canonical else sigencode_der
    return key.sign_digest_deterministic(digest, sigencode=encode) + b"\x01"


def verifies(key: SigningKey, digest: bytes, sig: bytes) -> bool:
    vk = VerifyingKey.from_string(pub(key), curve=SECP256k1)
    return vk.verify_digest(sig[:-1], digest, sigdecode=sigdecode_der)


# --- Digest ----------------------------------------------------------------------


def test_digest_commits_to_value_locktime_sequence_outputs_and_script():
    tx = spend_tx(locktime=LOCK)
    base = ticket_sighash(tx, 0, SCRIPT, VALUE)
    assert len(base) == 32
    other_script = TicketScript(pub(HOLDER), pub(CLUB), LOCK + 1)
    changed = {
        ticket_sighash(tx, 0, SCRIPT, VALUE + 1),
        ticket_sighash(spend_tx(locktime=LOCK + 1), 0, SCRIPT, VALUE),
        ticket_sighash(spend_tx(locktime=LOCK, sequence=0xFFFFFFFE), 0, SCRIPT, VALUE),
        ticket_sighash(tx, 0, other_script, VALUE),
        ticket_sighash(spend_tx(locktime=LOCK, extra_input=True), 0, SCRIPT, VALUE),
    }
    assert base not in changed and len(changed) == 5


def test_digest_is_the_bip143_digest_of_the_witness_script():
    tx = spend_tx()
    assert ticket_sighash(tx, 0, SCRIPT, VALUE) == bip143_sighash(
        tx, 0, SCRIPT.witness_script, VALUE
    )


@pytest.mark.parametrize(
    ("index", "value", "sighash_type"),
    [(1, VALUE, 1), (-1, VALUE, 1), (0, -1, 1), (0, True, 1), (0, VALUE, 0x81), (0, VALUE, 2)],
)
def test_digest_rejects_bad_requests(index, value, sighash_type):
    with pytest.raises(SignatureError):
        bip143_sighash(spend_tx(), index, SCRIPT.witness_script, value, sighash_type)


# --- Signatures ------------------------------------------------------------------


def test_real_signatures_pass_and_verify():
    digest = ticket_sighash(spend_tx(), 0, SCRIPT, VALUE)
    for key in (HOLDER, CLUB):
        sig = check_signature(sign(key, digest))
        assert verifies(key, digest, sig)


def test_der_signature_round_trips_and_normalizes_high_s():
    digest = ticket_sighash(spend_tx(), 0, SCRIPT, VALUE)
    sig = sign(HOLDER, digest)
    r, s = signature_values(sig)
    assert der_signature(r, s) == sig
    high = der_signature(r, SECP256K1_N - s)
    assert high == sig  # normalized back to low S
    assert verifies(HOLDER, digest, high)


def der_integer(value: int) -> bytes:
    body = value.to_bytes((value.bit_length() + 7) // 8, "big")
    body = b"\x00" + body if body[0] & 0x80 else body
    return b"\x02" + bytes([len(body)]) + body


def high_s_signature() -> bytes:
    """The high-S twin of a valid signature, encoded without normalizing."""
    digest = ticket_sighash(spend_tx(), 0, SCRIPT, VALUE)
    r, s = signature_values(sign(HOLDER, digest))
    content = der_integer(r) + der_integer(SECP256K1_N - s)
    return b"\x30" + bytes([len(content)]) + content + b"\x01"


def test_high_s_is_rejected():
    with pytest.raises(SignatureError, match="low S"):
        check_signature(high_s_signature())


def good_sig() -> bytes:
    return sign(HOLDER, ticket_sighash(spend_tx(), 0, SCRIPT, VALUE))


@pytest.mark.parametrize(
    "mutate",
    [
        lambda s: s[:-1] + b"\x02",  # SIGHASH_NONE
        lambda s: s[:-1] + b"\x81",  # ALL|ANYONECANPAY
        lambda s: s[:-1],  # no sighash byte
        lambda s: b"\x31" + s[1:],  # not a SEQUENCE
        lambda s: s[:1] + bytes([s[1] + 1]) + s[2:],  # wrong length
        lambda s: s + b"\x00",  # trailing byte
        lambda s: b"",
        lambda s: "text",
    ],
    ids=["none", "anyonecanpay", "no-type", "tag", "length", "trailing", "empty", "str"],
)
def test_malformed_signatures_are_rejected(mutate):
    with pytest.raises(SignatureError):
        check_signature(mutate(good_sig()))


def test_non_minimal_integer_padding_is_rejected():
    sig = good_sig()
    len_r = sig[3]
    r = sig[4 : 4 + len_r]
    padded = b"\x02" + bytes([len_r + 1]) + b"\x00" + r + sig[4 + len_r : -1]
    bad = b"\x30" + bytes([len(padded)]) + padded + b"\x01"
    if r[0] & 0x80:  # padding is required there, so pad twice to make it non-minimal
        padded = b"\x02" + bytes([len_r + 2]) + b"\x00\x00" + r + sig[4 + len_r : -1]
        bad = b"\x30" + bytes([len(padded)]) + padded + b"\x01"
    with pytest.raises(SignatureError):
        check_signature(bad)


@pytest.mark.parametrize(("r", "s"), [(0, 1), (1, 0), (SECP256K1_N, 1)])
def test_der_signature_rejects_out_of_range_values(r, s):
    with pytest.raises(SignatureError):
        der_signature(r, s)


# --- Witness stacks --------------------------------------------------------------


def sigs(tx: Tx) -> tuple[bytes, bytes]:
    digest = ticket_sighash(tx, 0, SCRIPT, VALUE)
    return sign(HOLDER, digest), sign(CLUB, digest)


def test_cooperative_stack_order():
    holder_sig, club_sig = sigs(spend_tx())
    stack = cooperative_witness(SCRIPT, holder_sig=holder_sig, club_sig=club_sig)
    # Bottom to top: club, holder (checked first by OP_CHECKSIGVERIFY), OP_IF true, script.
    assert stack == (club_sig, holder_sig, b"\x01", SCRIPT.witness_script)
    assert witness_path(stack, SCRIPT) == COOPERATIVE


def test_holder_only_stack_uses_an_empty_false():
    holder_sig, _ = sigs(spend_tx(locktime=LOCK))
    stack = holder_only_witness(SCRIPT, holder_sig=holder_sig)
    assert stack == (holder_sig, b"", SCRIPT.witness_script)
    assert witness_path(stack, SCRIPT) == HOLDER_ONLY


def test_ticket_witness_checks_the_path_and_signers():
    holder_sig, club_sig = sigs(spend_tx())
    with pytest.raises(WitnessError, match="club's signature"):
        ticket_witness(SCRIPT, COOPERATIVE, holder_sig=holder_sig)
    with pytest.raises(WitnessError, match="no club signature"):
        ticket_witness(SCRIPT, HOLDER_ONLY, holder_sig=holder_sig, club_sig=club_sig)
    with pytest.raises(WitnessError, match="path"):
        ticket_witness(SCRIPT, "club_only", holder_sig=holder_sig)
    with pytest.raises(SignatureError):
        ticket_witness(SCRIPT, HOLDER_ONLY, holder_sig=b"\x30\x00")


@pytest.mark.parametrize(
    "stack",
    [
        (),
        (b"x", b"", b"other script"),
        (b"sig", b"\x00", SCRIPT.witness_script),  # non-minimal false
        (b"a", b"b", b"\x02", SCRIPT.witness_script),
    ],
)
def test_witness_path_rejects_foreign_stacks(stack):
    with pytest.raises(SignatureError):
        witness_path(stack, SCRIPT)


def test_witness_encoding_round_trips():
    holder_sig, club_sig = sigs(spend_tx())
    stack = cooperative_witness(SCRIPT, holder_sig=holder_sig, club_sig=club_sig)
    assert decode_witness(encode_witness(stack)) == stack


# --- Transaction conditions --------------------------------------------------------


def test_cooperative_path_has_no_locktime_condition():
    check_spend(spend_tx(locktime=0, sequence=SEQUENCE_FINAL), 0, SCRIPT, COOPERATIVE)


def test_holder_only_needs_locktime_at_lock_height_and_non_final_sequence():
    check_spend(spend_tx(locktime=LOCK), 0, SCRIPT, HOLDER_ONLY)
    check_spend(spend_tx(locktime=LOCK + 500), 0, SCRIPT, HOLDER_ONLY)
    with pytest.raises(WitnessError, match="below the ticket's lock height"):
        check_spend(spend_tx(locktime=LOCK - 1), 0, SCRIPT, HOLDER_ONLY)
    with pytest.raises(WitnessError, match="0xffffffff"):
        check_spend(spend_tx(locktime=LOCK, sequence=SEQUENCE_FINAL), 0, SCRIPT, HOLDER_ONLY)
    with pytest.raises(WitnessError, match="timestamp"):
        check_spend(spend_tx(locktime=1_700_000_000), 0, SCRIPT, HOLDER_ONLY)
    with pytest.raises(WitnessError, match="does not exist"):
        check_spend(spend_tx(locktime=LOCK), 3, SCRIPT, HOLDER_ONLY)


# --- PSBT finalize and extract -------------------------------------------------------


def ticket_psbt(tx: Tx) -> Psbt:
    psbt = Psbt(tx)
    psbt.set_witness_utxo(0, TxOut(VALUE, SCRIPT.script_pubkey))
    psbt.set_input_witness_script(0, SCRIPT.witness_script)
    psbt.inputs[0][bytes([PSBT_IN_SIGHASH_TYPE])] = (1).to_bytes(4, "little")
    return psbt


@pytest.mark.parametrize("path", [COOPERATIVE, HOLDER_ONLY])
def test_finalize_and_extract(path):
    tx = spend_tx(locktime=LOCK)
    psbt = ticket_psbt(tx)
    holder_sig, club_sig = sigs(tx)
    add_partial_signature(psbt, 0, SCRIPT.holder_pubkey, holder_sig)
    if path == COOPERATIVE:
        add_partial_signature(psbt, 0, SCRIPT.club_pubkey, club_sig)
    finalize_ticket_input(Psbt.from_base64(psbt.to_base64()), 0, SCRIPT, path)  # copy is fine
    finalize_ticket_input(psbt, 0, SCRIPT, path)
    assert set(psbt.inputs[0]) == {
        bytes([PSBT_IN_WITNESS_UTXO]),
        bytes([PSBT_IN_FINAL_SCRIPTWITNESS]),
    }
    signed = extract_transaction(Psbt.from_base64(psbt.to_base64()))
    assert witness_path(signed.witnesses[0], SCRIPT) == path
    assert signed.txid == tx.txid  # segwit: signing does not change the txid
    assert Tx.parse(signed.serialize()) == signed


def test_finalize_needs_the_right_signatures_and_utxo():
    tx = spend_tx(locktime=LOCK)
    holder_sig, club_sig = sigs(tx)
    psbt = ticket_psbt(tx)
    with pytest.raises(WitnessError, match="holder has not signed"):
        finalize_ticket_input(psbt, 0, SCRIPT, HOLDER_ONLY)
    add_partial_signature(psbt, 0, SCRIPT.holder_pubkey, holder_sig)
    with pytest.raises(WitnessError, match="club has not signed"):
        finalize_ticket_input(psbt, 0, SCRIPT, COOPERATIVE)
    other = TicketScript(pub(HOLDER), pub(CLUB), LOCK + 1)
    with pytest.raises(WitnessError, match="P2WSH output"):
        finalize_ticket_input(psbt, 0, other, HOLDER_ONLY)
    psbt.set_input_witness_script(0, other.witness_script)
    with pytest.raises(WitnessError, match="different witness script"):
        finalize_ticket_input(psbt, 0, SCRIPT, HOLDER_ONLY)
    with pytest.raises(SignatureError):
        add_partial_signature(psbt, 0, SCRIPT.club_pubkey, high_s_signature())
    early = ticket_psbt(spend_tx(locktime=LOCK - 1))
    add_partial_signature(early, 0, SCRIPT.holder_pubkey, holder_sig)
    with pytest.raises(WitnessError, match="lock height"):
        finalize_ticket_input(early, 0, SCRIPT, HOLDER_ONLY)


def test_extract_needs_every_input_final():
    psbt = ticket_psbt(spend_tx(locktime=LOCK))
    with pytest.raises(WitnessError, match="not finalized"):
        extract_transaction(psbt)
