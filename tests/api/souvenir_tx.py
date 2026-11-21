"""Builds a holder-only ticket spend in Python, the way the wallet does (WALLET-14)."""

from __future__ import annotations

import hashlib

from campus_tickets_chain.psbt import SEQUENCE_FINAL, OutPoint, Tx, TxIn
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut, p2wpkh_script
from coincurve import PrivateKey

HOLDER_SECRET = hashlib.sha256(b"souvenir test holder").digest()
HOLDER_KEY = PrivateKey(HOLDER_SECRET)
HOLDER = HOLDER_KEY.public_key.format(compressed=True).hex()


def souvenir_tx(
    outpoint: str,
    club_pubkey: str,
    lock_height: int,
    *,
    locktime: int | None = None,
    sequence: int = 0xFFFFFFFD,
    value: int = 800,
    key: PrivateKey = HOLDER_KEY,
    holder: str = HOLDER,
    extra_input: str | None = None,
    sighash: int = 0x01,
    branch: bytes = b"",
) -> str:
    script = TicketScript.from_hex(holder, club_pubkey, lock_height)
    txid, _, vout = outpoint.partition(":")
    inputs = [TxIn(OutPoint(txid, int(vout)), b"", sequence)]
    if extra_input:
        other, _, n = extra_input.partition(":")
        inputs.append(TxIn(OutPoint(other, int(n)), b"", sequence))
    unsigned = Tx(
        2,
        tuple(inputs),
        (TxOut(value, p2wpkh_script(bytes.fromhex(holder))),),
        lock_height if locktime is None else locktime,
    )
    digest = ticket_sighash(unsigned, 0, script, 1000)
    sig = key.sign(digest, hasher=None) + bytes([sighash])
    stack = (sig, branch, script.witness_script)
    witnesses = (stack,) + ((b"",),) * (len(inputs) - 1)
    return Tx(2, unsigned.inputs, unsigned.outputs, unsigned.locktime, witnesses).serialize().hex()


__all__ = ["HOLDER", "HOLDER_KEY", "SEQUENCE_FINAL", "souvenir_tx"]
