"""CHAIN-09: PSBTs signed by the wallet's bitcoinjs-lib code are read and checked here.

The fixture (bitcoinjs_fixture.py) is a transfer PSBT built in Python and signed
by apps/wallet/src/transfers/transferPsbt.js. Python must read it byte for byte,
accept the holder's signature exactly where services/chain checks it, finish it
with the club's signature, and refuse anything tampered with.
"""

from __future__ import annotations

import json

import pytest
from bitcoinjs_fixture import (
    CLUB_SECRET,
    FIXTURE,
    TICKET_VALUE,
    build,
    node,
    scripts,
    sign_with_bitcoinjs,
    unsigned_psbt,
)
from campus_tickets_chain.club_signer import ClubSigner, verify_signature
from campus_tickets_chain.cosign import CosignError, check_move
from campus_tickets_chain.move import TicketInput
from campus_tickets_chain.psbt import PSBT_IN_PARTIAL_SIG, Psbt, PsbtError
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.witness import (
    COOPERATIVE,
    add_partial_signature,
    finalize_ticket_input,
    partial_signature,
)

DATA = json.loads(FIXTURE.read_text())
needs_node = pytest.mark.skipif(node() is None, reason="node not found")


def signed() -> Psbt:
    return Psbt.from_base64(DATA["signed_psbt"])


def ticket_input() -> TicketInput:
    current, _ = scripts()
    return TicketInput.holder_output(DATA["ticket_outpoint"], current, TICKET_VALUE)


def test_the_unsigned_psbt_is_the_one_python_builds():
    psbt = unsigned_psbt()
    assert psbt.to_base64() == DATA["unsigned_psbt"]
    assert psbt.tx.txid == DATA["txid"]


def test_bitcoinjs_output_round_trips_byte_for_byte():
    assert signed().to_base64() == DATA["signed_psbt"]


def test_bitcoinjs_changed_nothing_but_the_signature():
    before, after = Psbt.from_base64(DATA["unsigned_psbt"]), signed()
    assert after.tx == before.tx
    assert after.outputs == before.outputs
    assert after.inputs[1] == before.inputs[1]  # the club's fee input is untouched
    added = {k: v for k, v in after.inputs[0].items() if k not in before.inputs[0]}
    assert list(added) == [bytes([PSBT_IN_PARTIAL_SIG]) + bytes.fromhex(DATA["holder_pubkey"])]


def test_the_holder_signature_verifies_against_the_bip143_digest():
    current, _ = scripts()
    psbt = signed()
    digest = ticket_sighash(psbt.tx, 0, current, TICKET_VALUE)
    assert digest.hex() == DATA["sighash"]
    sig = partial_signature(psbt, 0, current.holder_pubkey)
    assert sig is not None and sig[-1] == 0x01  # strict DER, low S, SIGHASH_ALL
    assert verify_signature(current.holder_pubkey, digest, sig)


def test_cosign_checks_accept_it_and_the_club_can_finish_it():
    current, new = scripts()
    psbt = signed()
    assert check_move(psbt, ticket_input(), new, current) == 0
    club = ClubSigner(CLUB_SECRET)
    digest = ticket_sighash(psbt.tx, 0, current, TICKET_VALUE)
    add_partial_signature(psbt, 0, current.club_pubkey, club.sign(digest))
    finalize_ticket_input(psbt, 0, current, COOPERATIVE)
    witness = psbt.inputs[0][bytes([0x08])]
    assert current.witness_script.hex() in witness.hex()


def tampered(position_from_end: int) -> Psbt:
    current, _ = scripts()
    psbt = signed()
    key = bytes([PSBT_IN_PARTIAL_SIG]) + current.holder_pubkey
    sig = bytearray(psbt.inputs[0][key])
    sig[-position_from_end] ^= 0x01
    psbt.inputs[0][key] = bytes(sig)
    return psbt


@pytest.mark.parametrize("position", [2, 10, 1])
def test_a_tampered_signature_does_not_verify(position):
    current, _ = scripts()
    psbt = tampered(position)
    digest = ticket_sighash(psbt.tx, 0, current, TICKET_VALUE)
    assert not verify_signature(
        current.holder_pubkey, digest, partial_signature(psbt, 0, current.holder_pubkey)
    )


def test_the_signature_does_not_cover_another_transaction():
    """A valid signature moved onto a PSBT paying elsewhere fails the digest check."""
    current, new = scripts()
    psbt = signed()
    other = unsigned_psbt()
    other.tx = type(other.tx)(
        other.tx.version,
        other.tx.inputs,
        (
            other.tx.outputs[0],
            type(other.tx.outputs[1])(
                other.tx.outputs[1].value - 1, other.tx.outputs[1].script_pubkey
            ),
        ),
        other.tx.locktime,
    )
    digest = ticket_sighash(other.tx, 0, current, TICKET_VALUE)
    assert not verify_signature(
        current.holder_pubkey, digest, partial_signature(psbt, 0, current.holder_pubkey)
    )


def test_a_signed_psbt_with_a_changed_output_fails_the_move_check():
    current, new = scripts()
    _, other = scripts()
    psbt = signed()
    del psbt.outputs[0][bytes([0x01])]
    psbt.tx = type(psbt.tx)(psbt.tx.version, psbt.tx.inputs, psbt.tx.outputs[::-1], 0)
    psbt.outputs.reverse()
    with pytest.raises(CosignError):
        check_move(psbt, ticket_input(), new, current)


def test_corrupt_bitcoinjs_bytes_are_rejected():
    import base64

    raw = bytearray(base64.b64decode(DATA["signed_psbt"]))
    raw[-3] ^= 0xFF  # inside the last output map
    with pytest.raises(PsbtError):
        Psbt.from_bytes(bytes(raw) + b"\x00")


@needs_node
def test_bitcoinjs_still_signs_exactly_the_fixture():
    """Re-signs live with the wallet code: RFC 6979 makes the result identical."""
    assert build()["signed_psbt"] == DATA["signed_psbt"]


@needs_node
def test_the_wallet_refuses_a_psbt_to_someone_else():
    psbt = unsigned_psbt()
    result = sign_with_bitcoinjs(psbt.to_base64(), to_pubkey=DATA["club_pubkey"], txid=psbt.tx.txid)
    assert result.returncode == 2
    assert result.stderr.strip() == "wrong_new_holder"
