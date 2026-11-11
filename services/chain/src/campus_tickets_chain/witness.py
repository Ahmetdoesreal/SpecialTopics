"""Witnesses for the two ways to spend a ticket output (CHAIN-02).

The ticket script (``ticket_script.py``) has two branches:

    OP_IF    <holder> OP_CHECKSIGVERIFY <club> OP_CHECKSIG          cooperative
    OP_ELSE  <lock_height> OP_CLTV OP_DROP <holder> OP_CHECKSIG      holder only
    OP_ENDIF

Witness stacks (first item is the bottom of the stack):

- **cooperative**: ``<club_sig> <holder_sig> 0x01 <witness_script>``. ``0x01``
  takes the IF branch; the holder's signature is on top because it is checked
  first.
- **holder only**: ``<holder_sig> <empty> <witness_script>``. The empty item
  (minimal false) takes the ELSE branch. The spending transaction must have
  ``nLockTime >= lock_height`` (a block height) and a non-final ``nSequence``
  on that input, or OP_CHECKLOCKTIMEVERIFY fails.

Both signatures are over ``sighash.ticket_sighash`` and are checked with
``sighash.check_signature``. Signing itself stays with the signers (club
wallet, holder wallet); this module builds and checks what they produce.
"""

from __future__ import annotations

from collections.abc import Iterable

from campus_tickets_chain.psbt import (
    PSBT_IN_FINAL_SCRIPTWITNESS,
    PSBT_IN_PARTIAL_SIG,
    PSBT_IN_WITNESS_UTXO,
    SEQUENCE_FINAL,
    Psbt,
    PsbtError,
    Tx,
    _Reader,
    _var_bytes,
)
from campus_tickets_chain.sighash import SignatureError, check_signature
from campus_tickets_chain.ticket_script import LOCKTIME_THRESHOLD, TicketScript
from campus_tickets_chain.tx import varint

COOPERATIVE = "cooperative"
HOLDER_ONLY = "holder_only"
PATHS = (COOPERATIVE, HOLDER_ONLY)


class WitnessError(SignatureError):
    """A witness or spending transaction that would not be valid."""


# --- Witness stacks --------------------------------------------------------------


def cooperative_witness(
    script: TicketScript, *, holder_sig: bytes, club_sig: bytes
) -> tuple[bytes, ...]:
    """Holder + club: any time (transfers, check-in moves)."""
    return (check_signature(club_sig), check_signature(holder_sig), b"\x01", script.witness_script)


def holder_only_witness(script: TicketScript, *, holder_sig: bytes) -> tuple[bytes, ...]:
    """Holder alone, from ``lock_height`` on (the souvenir path)."""
    return (check_signature(holder_sig), b"", script.witness_script)


def ticket_witness(
    script: TicketScript,
    path: str,
    *,
    holder_sig: bytes,
    club_sig: bytes | None = None,
) -> tuple[bytes, ...]:
    if path == COOPERATIVE:
        if club_sig is None:
            raise WitnessError("the cooperative path needs the club's signature")
        return cooperative_witness(script, holder_sig=holder_sig, club_sig=club_sig)
    if path == HOLDER_ONLY:
        if club_sig is not None:
            raise WitnessError("the holder-only path takes no club signature")
        return holder_only_witness(script, holder_sig=holder_sig)
    raise WitnessError(f"path must be one of {PATHS}, got {path!r}")


def witness_path(witness: Iterable[bytes], script: TicketScript) -> str:
    """Which branch a ticket witness takes; WitnessError if it is not a ticket witness."""
    stack = tuple(witness)
    if not stack or stack[-1] != script.witness_script:
        raise WitnessError("the witness does not end with this ticket's witness script")
    if len(stack) == 4 and stack[2] == b"\x01":
        check_signature(stack[0])
        check_signature(stack[1])
        return COOPERATIVE
    if len(stack) == 3 and stack[1] == b"":
        check_signature(stack[0])
        return HOLDER_ONLY
    raise WitnessError("the witness matches neither ticket spending path")


def check_spend(tx: Tx, index: int, script: TicketScript, path: str) -> None:
    """Transaction-level conditions of the path (the script checks them on chain).

    The holder-only path needs a height-based ``nLockTime`` at or above the
    ticket's lock height and a non-final ``nSequence`` on the ticket input.
    """
    if path not in PATHS:
        raise WitnessError(f"path must be one of {PATHS}, got {path!r}")
    if not 0 <= index < len(tx.inputs):
        raise WitnessError(f"input {index} does not exist")
    if path != HOLDER_ONLY:
        return
    if tx.inputs[index].sequence == SEQUENCE_FINAL:
        raise WitnessError("nSequence 0xffffffff disables nLockTime; CLTV would fail")
    if tx.locktime >= LOCKTIME_THRESHOLD:
        raise WitnessError("nLockTime is a timestamp; the ticket lock is a block height")
    if tx.locktime < script.lock_height:
        raise WitnessError(
            f"nLockTime {tx.locktime} is below the ticket's lock height {script.lock_height}"
        )


# --- PSBT ------------------------------------------------------------------------


def partial_signature(psbt: Psbt, index: int, pubkey: bytes) -> bytes | None:
    return psbt.inputs[index].get(bytes([PSBT_IN_PARTIAL_SIG]) + pubkey)


def add_partial_signature(psbt: Psbt, index: int, pubkey: bytes, sig: bytes) -> None:
    """Store a signer's signature for the ticket input (BIP174 PSBT_IN_PARTIAL_SIG)."""
    psbt.inputs[index][bytes([PSBT_IN_PARTIAL_SIG]) + pubkey] = check_signature(sig)


def finalize_ticket_input(psbt: Psbt, index: int, script: TicketScript, path: str) -> None:
    """Turn the partial signatures on a ticket input into its final witness (BIP174 finalizer).

    The input's witness UTXO must pay this ticket script and, if present, its
    witness script must be this one. Afterwards only the witness UTXO and the
    final witness remain on the input, as BIP174 requires.
    """
    if not 0 <= index < len(psbt.inputs):
        raise WitnessError(f"input {index} does not exist")
    utxo = psbt.witness_utxo(index)
    if utxo is None or utxo.script_pubkey != script.script_pubkey:
        raise WitnessError(f"input {index} does not spend this ticket's P2WSH output")
    stored = psbt.input_witness_script(index)
    if stored is not None and stored != script.witness_script:
        raise WitnessError(f"input {index} carries a different witness script")
    check_spend(psbt.tx, index, script, path)
    holder_sig = partial_signature(psbt, index, script.holder_pubkey)
    if holder_sig is None:
        raise WitnessError("the holder has not signed")
    club_sig = partial_signature(psbt, index, script.club_pubkey) if path == COOPERATIVE else None
    if path == COOPERATIVE and club_sig is None:
        raise WitnessError("the club has not signed")
    stack = ticket_witness(script, path, holder_sig=holder_sig, club_sig=club_sig)
    keep = bytes([PSBT_IN_WITNESS_UTXO])
    psbt.inputs[index] = {
        keep: psbt.inputs[index][keep],
        bytes([PSBT_IN_FINAL_SCRIPTWITNESS]): encode_witness(stack),
    }


def encode_witness(stack: Iterable[bytes]) -> bytes:
    items = tuple(stack)
    return varint(len(items)) + b"".join(_var_bytes(item) for item in items)


def decode_witness(data: bytes) -> tuple[bytes, ...]:
    reader = _Reader(data)
    stack = tuple(reader.bytes_() for _ in range(reader.varint()))
    if not reader.done:
        raise PsbtError("trailing bytes after witness")
    return stack


def extract_transaction(psbt: Psbt) -> Tx:
    """The signed transaction, once every input has a final witness (BIP174 extractor)."""
    witnesses = []
    for index, entries in enumerate(psbt.inputs):
        final = entries.get(bytes([PSBT_IN_FINAL_SCRIPTWITNESS]))
        if final is None:
            raise WitnessError(f"input {index} is not finalized")
        witnesses.append(decode_witness(final))
    tx = psbt.tx
    return Tx(tx.version, tx.inputs, tx.outputs, tx.locktime, tuple(witnesses))
