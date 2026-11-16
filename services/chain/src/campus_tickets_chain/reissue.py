"""Replacement output for a lost ticket (CHAIN-14).

When a holder loses the key that controls their ticket, the organizer voids the
old output and the club mints one fresh ticket output in its place. The new
output is an ordinary unassigned mint output (``TICKET_OUTPUT_VALUE_SAT`` P2WPKH
to the club key, CHAIN-04), so it is then assigned to the holder's new key like
any other ticket.

The chain cannot "void" an output that is locked 2-of-2 with the holder: the old
output stays on chain. Voiding is a record in the store (``void`` /
``replacedBy`` in RDF/PROV-O, written by ``services/data`` through ``API-05``);
this module only checks the old output and mints the replacement, and returns
``{replacement_txid, replacement_vout, voided_outpoint}`` for that record.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from campus_tickets_chain.mint import Rpc, btc_to_sat, mint_tickets
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT

_OUTPOINT = re.compile(r"^([0-9a-fA-F]{64}):([0-9]{1,10})$")


class ReissueError(RuntimeError):
    """The old output cannot be voided, or the replacement could not be minted."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def parse_outpoint(text: str) -> tuple[str, int]:
    """``txid:vout`` -> (lower-case txid, vout); ValueError if malformed."""
    match = _OUTPOINT.match(text or "")
    if not match or int(match[2]) > 2**32 - 1:
        raise ValueError(f"outpoint must be <64 hex txid>:<vout>, got {text!r}")
    return match[1].lower(), int(match[2])


@dataclass(frozen=True)
class Reissue:
    replacement_txid: str
    replacement_vout: int
    voided_outpoint: str
    fee_sat: int
    hex: str
    broadcast: bool

    @property
    def replacement_outpoint(self) -> str:
        return f"{self.replacement_txid}:{self.replacement_vout}"

    def as_dict(self) -> dict[str, Any]:
        """The result API-05 hands to services/data."""
        return {
            "replacement_txid": self.replacement_txid,
            "replacement_vout": self.replacement_vout,
            "voided_outpoint": self.voided_outpoint,
        }


def check_voidable(node: Rpc, outpoint: str, *, script_pubkey_hex: str | None = None) -> None:
    """Raise ReissueError unless ``outpoint`` is an unspent ticket output.

    A spent output means the ticket moved (or was already reissued and swept):
    voiding it would void the wrong holder. ``gettxout`` with the mempool counts a
    spend that is still unconfirmed. If ``script_pubkey_hex`` is given (the
    holder's P2WSH from the store), the output must carry exactly that script.
    """
    txid, vout = parse_outpoint(outpoint)
    out = node.call("gettxout", txid, vout, True)
    if out is None:
        raise ReissueError(
            "output_spent", f"{txid}:{vout} is spent or unknown; only an unspent ticket is voided"
        )
    if btc_to_sat(Decimal(str(out["value"]))) != TICKET_OUTPUT_VALUE_SAT:
        raise ReissueError("not_a_ticket", f"{txid}:{vout} is not a ticket output")
    if script_pubkey_hex is not None and out["scriptPubKey"]["hex"] != script_pubkey_hex.lower():
        raise ReissueError(
            "script_mismatch", f"{txid}:{vout} does not carry the ticket's recorded script"
        )


def reissue_ticket(
    wallet: Rpc,
    club_pubkey: str,
    voided_outpoint: str,
    *,
    script_pubkey_hex: str | None = None,
    fee_rate_sat_vb: Decimal | int = 2,
    broadcast: bool = True,
) -> Reissue:
    """Check the old output, then mint one replacement ticket output to the club key."""
    txid, vout = parse_outpoint(voided_outpoint)
    voided = f"{txid}:{vout}"
    check_voidable(wallet, voided, script_pubkey_hex=script_pubkey_hex)
    minted = mint_tickets(
        wallet, club_pubkey, 1, fee_rate_sat_vb=fee_rate_sat_vb, broadcast=broadcast
    )
    return Reissue(
        replacement_txid=minted.txid,
        replacement_vout=minted.ticket_vouts[0],
        voided_outpoint=voided,
        fee_sat=minted.fee_sat,
        hex=minted.hex,
        broadcast=minted.broadcast,
    )
