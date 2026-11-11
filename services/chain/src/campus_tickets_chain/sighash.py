"""Signature digests and signature checks for ticket inputs (CHAIN-02).

``bip143_sighash`` is the segwit v0 digest a signature commits to; for a ticket
output the script code is the ticket's witness script. Signatures are DER ECDSA
plus the sighash byte as Bitcoin Core relays them: strict DER (BIP66), low S
(BIP62) and ``SIGHASH_ALL`` only.
"""

from __future__ import annotations

import hashlib

from campus_tickets_chain.psbt import Tx
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import varint

SIGHASH_ALL = 0x01

# secp256k1 group order; a low-S signature has s <= N // 2.
SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141


class SignatureError(ValueError):
    """A digest request or signature that Bitcoin Core would not accept."""


def _sha256d(data: bytes) -> bytes:
    return hashlib.sha256(hashlib.sha256(data).digest()).digest()


# --- BIP143 ----------------------------------------------------------------------


def bip143_sighash(
    tx: Tx, index: int, script_code: bytes, value: int, sighash_type: int = SIGHASH_ALL
) -> bytes:
    """The BIP143 (segwit v0) digest a signature for ``tx.inputs[index]`` commits to.

    ``script_code`` is the witness script for P2WSH. Only SIGHASH_ALL is used here.
    """
    if sighash_type != SIGHASH_ALL:
        raise SignatureError("only SIGHASH_ALL is supported")
    if not 0 <= index < len(tx.inputs):
        raise SignatureError(f"input {index} does not exist")
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise SignatureError("the spent output's value must be a non-negative integer")
    txin = tx.inputs[index]
    hash_prevouts = _sha256d(b"".join(i.prevout.serialize() for i in tx.inputs))
    hash_sequence = _sha256d(b"".join(i.sequence.to_bytes(4, "little") for i in tx.inputs))
    hash_outputs = _sha256d(b"".join(o.serialize() for o in tx.outputs))
    preimage = b"".join(
        [
            tx.version.to_bytes(4, "little"),
            hash_prevouts,
            hash_sequence,
            txin.prevout.serialize(),
            varint(len(script_code)) + script_code,
            value.to_bytes(8, "little"),
            txin.sequence.to_bytes(4, "little"),
            hash_outputs,
            tx.locktime.to_bytes(4, "little"),
            sighash_type.to_bytes(4, "little"),
        ]
    )
    return _sha256d(preimage)


def ticket_sighash(tx: Tx, index: int, script: TicketScript, value: int) -> bytes:
    """Digest holder and club sign to spend a ticket output (either path)."""
    return bip143_sighash(tx, index, script.witness_script, value)


# --- Signatures ------------------------------------------------------------------


def _der_valid(sig: bytes) -> bool:
    """Bitcoin Core's IsValidSignatureEncoding (BIP66), on DER + sighash byte."""
    if len(sig) < 9 or len(sig) > 73:
        return False
    if sig[0] != 0x30 or sig[1] != len(sig) - 3:
        return False
    len_r = sig[3]
    if 5 + len_r >= len(sig):
        return False
    len_s = sig[5 + len_r]
    if len_r + len_s + 7 != len(sig):
        return False
    if sig[2] != 0x02 or len_r == 0 or sig[4] & 0x80:
        return False
    if len_r > 1 and sig[4] == 0x00 and not sig[5] & 0x80:
        return False
    if sig[len_r + 4] != 0x02 or len_s == 0 or sig[len_r + 6] & 0x80:
        return False
    return not (len_s > 1 and sig[len_r + 6] == 0x00 and not sig[len_r + 7] & 0x80)


def signature_values(sig: bytes) -> tuple[int, int]:
    """(r, s) of a checked signature."""
    len_r = sig[3]
    r = int.from_bytes(sig[4 : 4 + len_r], "big")
    s = int.from_bytes(sig[6 + len_r : -1], "big")
    return r, s


def check_signature(sig: bytes) -> bytes:
    """Strict DER, low S, non-zero r/s, SIGHASH_ALL. Returns ``sig`` unchanged."""
    if not isinstance(sig, bytes | bytearray):
        raise SignatureError("a signature must be bytes")
    sig = bytes(sig)
    if not _der_valid(sig):
        raise SignatureError("signature is not strict DER with a sighash byte")
    if sig[-1] != SIGHASH_ALL:
        raise SignatureError(
            f"signature uses sighash type {sig[-1]:#04x}, only SIGHASH_ALL is used"
        )
    r, s = signature_values(sig)
    if not 0 < r < SECP256K1_N or not 0 < s < SECP256K1_N:
        raise SignatureError("signature r and s must be in 1..n-1")
    if s > SECP256K1_N // 2:
        raise SignatureError("signature S is high; signers must use low S (BIP62)")
    return sig


def der_signature(r: int, s: int, sighash_type: int = SIGHASH_ALL) -> bytes:
    """Encode (r, s) as strict DER + sighash byte, normalizing S to low S."""
    if not 0 < r < SECP256K1_N or not 0 < s < SECP256K1_N:
        raise SignatureError("r and s must be in 1..n-1")
    if s > SECP256K1_N // 2:
        s = SECP256K1_N - s

    def integer(value: int) -> bytes:
        body = value.to_bytes((value.bit_length() + 7) // 8, "big")
        if body[0] & 0x80:
            body = b"\x00" + body
        return b"\x02" + bytes([len(body)]) + body

    content = integer(r) + integer(s)
    return b"\x30" + bytes([len(content)]) + content + bytes([sighash_type])
