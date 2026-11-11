"""Bitcoin helpers for campus concert tickets. Signet and regtest only."""

from campus_tickets_chain.bech32 import decode_segwit_v0, encode_segwit_v0
from campus_tickets_chain.sighash import SIGHASH_ALL, check_signature, ticket_sighash
from campus_tickets_chain.ticket_script import (
    DEFAULT_CLTV_DELTA_BLOCKS,
    TicketScript,
    lock_height_for,
)
from campus_tickets_chain.witness import (
    COOPERATIVE,
    HOLDER_ONLY,
    WitnessError,
    cooperative_witness,
    finalize_ticket_input,
    holder_only_witness,
    ticket_witness,
)

__all__ = [
    "COOPERATIVE",
    "DEFAULT_CLTV_DELTA_BLOCKS",
    "HOLDER_ONLY",
    "SIGHASH_ALL",
    "TicketScript",
    "WitnessError",
    "check_signature",
    "cooperative_witness",
    "decode_segwit_v0",
    "encode_segwit_v0",
    "finalize_ticket_input",
    "holder_only_witness",
    "lock_height_for",
    "ticket_sighash",
    "ticket_witness",
]
