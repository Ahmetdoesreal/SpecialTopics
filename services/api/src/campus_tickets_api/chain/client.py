"""The chain operations the API needs, independent of how they are carried out."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Protocol

# Signet/mainnet target spacing; used to turn the event's end time into a height.
BLOCK_INTERVAL_S = 600
# One day of blocks after the event ends before the holder alone controls the output.
LOCK_MARGIN_BLOCKS = 144


class ChainError(Exception):
    """The chain refused or failed an operation (funding, broadcast, ...)."""


@dataclass(frozen=True)
class MintedOutputs:
    """A broadcast mint: one ticket output per seat at vouts 0..count-1."""

    txid: str
    count: int

    def outpoints(self) -> list[str]:
        return [f"{self.txid}:{vout}" for vout in range(self.count)]


class ChainClient(Protocol):
    def tip_height(self) -> int:
        """Current best block height."""

    def mint(self, event_id: str, count: int) -> MintedOutputs:
        """Broadcast one P2WPKH(club) output per ticket; raises ChainError."""

    def wait_confirmed(self, txid: str) -> None:
        """Block until ``txid`` has a confirmation; raises ChainError."""

    def assign(self, outpoint: str, holder_pubkey: str, lock_height: int) -> str:
        """Move the ticket at ``outpoint`` to P2WSH(holder + club, CLTV lock_height).

        Returns the new outpoint (the ticket output is always vout 0).
        """


def lock_height_for(tip_height: int, now: float, ends_at: float) -> int:
    """CLTV height that expires a day after the event ends (estimated from block time)."""
    remaining = max(0.0, ends_at - now)
    return tip_height + math.ceil(remaining / BLOCK_INTERVAL_S) + LOCK_MARGIN_BLOCKS
