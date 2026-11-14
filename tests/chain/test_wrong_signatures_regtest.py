"""CHAIN-03: wrong signatures on the holder-only path, after the lock.

Each case is rejected by Bitcoin Core, and ``check_signature`` refuses the
malformed ones before anything is broadcast.
"""

from __future__ import annotations

import pytest
from campus_tickets_chain.sighash import (
    SECP256K1_N,
    SignatureError,
    check_signature,
    ticket_sighash,
)
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.witness import holder_only_witness, witness_path
from ecdsa.util import sigencode_der
from spending import VALUE, accept, fund, mine, new_key, pub, sign, spend, with_witness

pytestmark = pytest.mark.regtest


@pytest.fixture
def open_ticket(regtest):
    """A ticket whose lock has passed and an unsigned holder-only spend of it."""
    holder, club = new_key(), new_key()
    lock = regtest.call("getblockcount") + 2
    script = TicketScript(pub(holder), pub(club), lock)
    outpoint = fund(regtest, script)
    mine(regtest, 3)
    tx = spend(regtest, outpoint, locktime=regtest.call("getblockcount"))
    return holder, club, script, tx


def raw_with(script, tx, holder_sig: bytes) -> str:
    """The witness as given (no check_signature), to see what the node says."""
    return with_witness(tx, (holder_sig, b"", script.witness_script))


def high_s(key, digest: bytes) -> bytes:
    r, s = key.sign_digest_deterministic(digest, sigencode=lambda r, s, order: (r, s))
    s = s if s > SECP256K1_N // 2 else SECP256K1_N - s
    return sigencode_der(r, s, SECP256K1_N) + b"\x01"


def test_the_holders_own_signature_is_accepted(regtest, open_ticket):
    holder, _, script, tx = open_ticket
    sig = sign(holder, ticket_sighash(tx, 0, script, VALUE))
    stack = holder_only_witness(script, holder_sig=sig)
    assert witness_path(stack, script) == "holder_only"
    assert accept(regtest, with_witness(tx, stack))["allowed"]


@pytest.mark.parametrize("signer", ["club", "stranger"])
def test_another_key_cannot_sign_for_the_holder(regtest, open_ticket, signer):
    holder, club, script, tx = open_ticket
    key = club if signer == "club" else new_key()
    sig = sign(key, ticket_sighash(tx, 0, script, VALUE))
    result = accept(regtest, raw_with(script, tx, check_signature(sig)))
    assert not result["allowed"]
    assert "script-verify-flag-failed" in result["reject-reason"]


@pytest.mark.parametrize(
    "digest_of",
    ["other-value", "other-locktime", "other-output"],
)
def test_a_signature_over_another_transaction_fails(regtest, open_ticket, digest_of):
    holder, _, script, tx = open_ticket
    if digest_of == "other-value":
        digest = ticket_sighash(tx, 0, script, VALUE + 1)
    elif digest_of == "other-locktime":
        other = type(tx)(tx.version, tx.inputs, tx.outputs, tx.locktime + 1)
        digest = ticket_sighash(other, 0, script, VALUE)
    else:
        (out,) = tx.outputs
        other = type(tx)(
            tx.version, tx.inputs, (type(out)(out.value - 1, out.script_pubkey),), tx.locktime
        )
        digest = ticket_sighash(other, 0, script, VALUE)
    result = accept(regtest, raw_with(script, tx, sign(holder, digest)))
    assert not result["allowed"]
    assert "script-verify-flag-failed" in result["reject-reason"]


def test_a_high_s_signature_is_refused_by_us_and_by_relay_policy(regtest, open_ticket):
    holder, _, script, tx = open_ticket
    sig = high_s(holder, ticket_sighash(tx, 0, script, VALUE))
    with pytest.raises(SignatureError, match="low S|high S|S value"):
        check_signature(sig)
    result = accept(regtest, raw_with(script, tx, sig))
    assert not result["allowed"]
    assert (
        "Non-canonical signature" in result["reject-reason"] or "LOW_S" in result["reject-reason"]
    )


@pytest.mark.parametrize(
    "mangle",
    ["empty", "no-sighash-byte", "sighash-none", "truncated", "not-der"],
)
def test_malformed_signatures_are_refused(regtest, open_ticket, mangle):
    holder, _, script, tx = open_ticket
    good = sign(holder, ticket_sighash(tx, 0, script, VALUE))
    sig = {
        "empty": b"",
        "no-sighash-byte": good[:-1],
        "sighash-none": good[:-1] + b"\x02",  # valid DER, but signed for ALL
        "truncated": good[:-5] + b"\x01",
        "not-der": b"\x31" + good[1:],
    }[mangle]
    with pytest.raises(SignatureError):
        check_signature(sig)
    result = accept(regtest, raw_with(script, tx, sig))
    assert not result["allowed"], mangle
    assert "script-verify-flag-failed" in result["reject-reason"], result
