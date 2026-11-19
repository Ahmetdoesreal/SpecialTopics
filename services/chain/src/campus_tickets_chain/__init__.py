"""Bitcoin helpers for campus concert tickets. Signet and regtest only."""

from campus_tickets_chain.bech32 import decode_segwit_v0, encode_segwit_v0
from campus_tickets_chain.club_signer import ClubSigner, SignerError, verify_signature
from campus_tickets_chain.cosign import (
    CosignError,
    CosignResult,
    add_fee_inputs,
    cosign_move,
)
from campus_tickets_chain.reissue import Reissue, ReissueError, check_voidable, reissue_ticket
from campus_tickets_chain.sighash import SIGHASH_ALL, check_signature, ticket_sighash
from campus_tickets_chain.ticket_script import (
    DEFAULT_CLTV_DELTA_BLOCKS,
    TicketScript,
    lock_height_for,
)
from campus_tickets_chain.timelock import (
    TimelockError,
    blocks_until_open,
    first_spend_height,
    holder_only_locktime,
    holder_only_status,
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
    "ClubSigner",
    "CosignError",
    "CosignResult",
    "DEFAULT_CLTV_DELTA_BLOCKS",
    "HOLDER_ONLY",
    "Reissue",
    "ReissueError",
    "SIGHASH_ALL",
    "SignerError",
    "TicketScript",
    "TimelockError",
    "WitnessError",
    "add_fee_inputs",
    "blocks_until_open",
    "check_signature",
    "check_voidable",
    "cooperative_witness",
    "cosign_move",
    "decode_segwit_v0",
    "encode_segwit_v0",
    "finalize_ticket_input",
    "first_spend_height",
    "holder_only_locktime",
    "holder_only_status",
    "holder_only_witness",
    "lock_height_for",
    "reissue_ticket",
    "ticket_sighash",
    "ticket_witness",
    "verify_signature",
]
