"""The holder's own spend of a ticket after its CLTV lock (WALLET-14).

From ``lock_height`` on, the ticket script's ELSE branch lets the holder spend
the output alone (``<holder_sig> <empty> <witness_script>``). The wallet builds
and signs that transaction; the API checks it is exactly that spend of this
ticket before broadcasting, so a mistake is explained instead of being a bare
node refusal. Nothing here signs: the club is not needed any more.

Checks, in order (``SouvenirRefusal.code``):

- ``invalid_tx``: not a transaction (hex, parse);
- ``not_this_ticket``: it must spend exactly one input, the ticket's outpoint;
- ``not_holder_only``: the witness must take the holder-only branch of this
  ticket's script (same holder key, club key and lock height);
- ``bad_locktime``: ``nLockTime`` a height ``>= lock_height`` and ``<= tip``
  (final in the next block), ``nSequence`` not final;
- ``bad_signature``: the holder's SIGHASH_ALL signature verifies (BIP143);
- ``no_output``: at least one output, values within the ticket's 1,000 sat.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from campus_tickets_chain.club_signer import verify_signature
from campus_tickets_chain.psbt import PsbtError, Tx
from campus_tickets_chain.sighash import SignatureError, ticket_sighash
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.timelock import blocks_until_open  # noqa: F401 (router)
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT
from campus_tickets_chain.witness import HOLDER_ONLY, WitnessError, check_spend, witness_path

MAX_TX_HEX = 20_000
SIGHASH_ALL = 0x01


@dataclass(frozen=True)
class SouvenirRefusal(Exception):
    code: str
    message: str

    def __str__(self) -> str:
        return self.message


def ticket_script(ticket: dict[str, Any], club_pubkey: str) -> TicketScript:
    return TicketScript.from_hex(ticket["holder_pubkey"], club_pubkey, int(ticket["lock_height"]))


def status(ticket: dict[str, Any], club_pubkey: str, tip_height: int) -> dict[str, Any]:
    """GET /tickets/{id}/souvenir: what the wallet needs to build the spend."""
    script = ticket_script(ticket, club_pubkey)
    left = blocks_until_open(script.lock_height, tip_height)
    return {
        "ticket_id": ticket["id"],
        "outpoint": ticket["outpoint"],
        "holder_pubkey": ticket["holder_pubkey"],
        "lock_height": script.lock_height,
        "tip_height": tip_height,
        "blocks_left": left,
        "open": left == 0,
        "witness_script_hex": script.witness_script.hex(),
        "value_sat": TICKET_OUTPUT_VALUE_SAT,
        "released_txid": ticket.get("released_txid"),
    }


def check_spend_tx(tx_hex: str, ticket: dict[str, Any], club_pubkey: str, tip_height: int) -> Tx:
    """The parsed transaction if it is this ticket's holder-only spend; else SouvenirRefusal."""
    script = ticket_script(ticket, club_pubkey)
    try:
        if len(tx_hex) > MAX_TX_HEX:
            raise ValueError("too long")
        tx = Tx.parse(bytes.fromhex(tx_hex))
    except (ValueError, PsbtError) as exc:
        raise SouvenirRefusal("invalid_tx", f"not a transaction: {exc}") from None
    txid, _, vout = ticket["outpoint"].partition(":")
    if len(tx.inputs) != 1 or (tx.inputs[0].prevout.txid, tx.inputs[0].prevout.vout) != (
        txid,
        int(vout),
    ):
        raise SouvenirRefusal("not_this_ticket", f"it must spend only {ticket['outpoint']}")
    try:
        if witness_path(tx.witnesses[0] if tx.witnesses else (), script) != HOLDER_ONLY:
            raise WitnessError("cooperative")
    except WitnessError as exc:
        raise SouvenirRefusal(
            "not_holder_only", f"the witness is not this ticket's holder-only spend: {exc}"
        ) from None
    except SignatureError as exc:  # encoding or sighash type of the holder's signature
        raise SouvenirRefusal("bad_signature", str(exc)) from None
    try:
        check_spend(tx, 0, script, HOLDER_ONLY)
    except WitnessError as exc:
        raise SouvenirRefusal("bad_locktime", str(exc)) from None
    if tx.locktime > tip_height:
        raise SouvenirRefusal(
            "bad_locktime",
            f"nLockTime {tx.locktime} is above the tip {tip_height}; use the current height",
        )
    if not tx.outputs or sum(out.value for out in tx.outputs) > TICKET_OUTPUT_VALUE_SAT:
        raise SouvenirRefusal(
            "no_output", f"outputs must exist and total at most {TICKET_OUTPUT_VALUE_SAT} sat"
        )
    sig = tx.witnesses[0][0]
    digest = ticket_sighash(tx, 0, script, TICKET_OUTPUT_VALUE_SAT)
    if sig[-1] != SIGHASH_ALL or not verify_signature(script.holder_pubkey, digest, sig):
        raise SouvenirRefusal("bad_signature", "the holder's signature does not verify")
    return tx
