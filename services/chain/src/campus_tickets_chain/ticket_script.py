"""Ticket holder output: P2WSH(2-of-2 holder + club, CLTV holder-only branch).

    OP_IF
        <holder> OP_CHECKSIGVERIFY <club> OP_CHECKSIG
    OP_ELSE
        <lock_height> OP_CHECKLOCKTIMEVERIFY OP_DROP <holder> OP_CHECKSIG
    OP_ENDIF

Until ``lock_height`` every move (transfer, check-in bookkeeping) needs both the
holder and the club. From ``lock_height`` on the holder alone controls the
output, so it becomes a souvenir the club can no longer touch.
Parameters: contracts/bitcoin-params.json (cltv.default_delta_blocks = 288).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

from campus_tickets_chain.bech32 import encode_segwit_v0
from campus_tickets_chain.script import (
    OP_CHECKLOCKTIMEVERIFY,
    OP_CHECKSIG,
    OP_CHECKSIGVERIFY,
    OP_DROP,
    OP_ELSE,
    OP_ENDIF,
    OP_IF,
    check_compressed_pubkey,
    disassemble,
    push_data,
    push_int,
)

DEFAULT_CLTV_DELTA_BLOCKS = 288  # ~48 hours after the event's end block
LOCKTIME_THRESHOLD = 500_000_000  # nLockTime values below this are block heights


def lock_height_for(event_end_block: int, delta_blocks: int = DEFAULT_CLTV_DELTA_BLOCKS) -> int:
    """CLTV height for an event: ``event_end_block + delta_blocks`` (default 288)."""
    if not isinstance(event_end_block, int) or event_end_block < 0:
        raise ValueError("event_end_block must be a non-negative block height")
    if not isinstance(delta_blocks, int) or delta_blocks < 1:
        raise ValueError("delta_blocks must be a positive number of blocks")
    return check_lock_height(event_end_block + delta_blocks)


def check_lock_height(lock_height: int) -> int:
    if isinstance(lock_height, bool) or not isinstance(lock_height, int):
        raise ValueError("lock_height must be an integer")
    if not 1 <= lock_height < LOCKTIME_THRESHOLD:
        raise ValueError(f"lock_height must be a block height in 1..{LOCKTIME_THRESHOLD - 1}")
    return lock_height


@dataclass(frozen=True)
class TicketScript:
    """Witness script, P2WSH scriptPubKey and address for one ticket holder output."""

    holder_pubkey: bytes
    club_pubkey: bytes
    lock_height: int

    def __post_init__(self) -> None:
        check_compressed_pubkey(self.holder_pubkey)
        check_compressed_pubkey(self.club_pubkey)
        if self.holder_pubkey == self.club_pubkey:
            raise ValueError("holder and club keys must differ")
        check_lock_height(self.lock_height)

    @classmethod
    def from_hex(cls, holder_pubkey: str, club_pubkey: str, lock_height: int) -> TicketScript:
        return cls(bytes.fromhex(holder_pubkey), bytes.fromhex(club_pubkey), lock_height)

    @property
    def witness_script(self) -> bytes:
        return b"".join(
            [
                bytes([OP_IF]),
                push_data(self.holder_pubkey),
                bytes([OP_CHECKSIGVERIFY]),
                push_data(self.club_pubkey),
                bytes([OP_CHECKSIG, OP_ELSE]),
                push_int(self.lock_height),
                bytes([OP_CHECKLOCKTIMEVERIFY, OP_DROP]),
                push_data(self.holder_pubkey),
                bytes([OP_CHECKSIG, OP_ENDIF]),
            ]
        )

    @property
    def witness_program(self) -> bytes:
        """SHA256 of the witness script (P2WSH program)."""
        return hashlib.sha256(self.witness_script).digest()

    @property
    def script_pubkey(self) -> bytes:
        """OP_0 <32-byte program>."""
        return bytes([0x00, 0x20]) + self.witness_program

    def address(self, network: str) -> str:
        """bech32 P2WSH address on ``regtest`` or ``signet``."""
        return encode_segwit_v0(network, self.witness_program)

    def asm(self) -> str:
        return disassemble(self.witness_script)
