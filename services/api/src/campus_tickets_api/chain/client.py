"""The chain operations the API needs, independent of how they are carried out."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Protocol

# Signet/mainnet target spacing; used to turn the event's end time into a height.
BLOCK_INTERVAL_S = 600
# Blocks after the event's end block before the holder alone controls the output:
# contracts/bitcoin-params.json cltv.default_delta_blocks (~48 hours).
LOCK_MARGIN_BLOCKS = 288


class ChainError(Exception):
    """The chain refused or failed an operation (funding, broadcast, ...).

    ``code`` names a refusal the caller can act on (e.g. ``output_spent`` for a
    reissue); ``None`` for plain failures.
    """

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class MintedOutputs:
    """A broadcast mint: one ticket output per seat at vouts 0..count-1."""

    txid: str
    count: int

    def outpoints(self) -> list[str]:
        return [f"{self.txid}:{vout}" for vout in range(self.count)]


@dataclass(frozen=True)
class Reissued:
    """A lost ticket's replacement output (CHAIN-14): one fresh P2WPKH(club) output."""

    replacement_txid: str
    replacement_vout: int
    voided_outpoint: str

    @property
    def replacement_outpoint(self) -> str:
        return f"{self.replacement_txid}:{self.replacement_vout}"


class ChainClient(Protocol):
    def tip_height(self) -> int:
        """Current best block height."""

    def mint(self, event_id: str, count: int) -> MintedOutputs:
        """Broadcast one P2WPKH(club) output per ticket; raises ChainError."""

    def wait_confirmed(self, txid: str) -> None:
        """Block until ``txid`` has a confirmation; raises ChainError.

        ``code="timeout"`` / ``"unavailable"``: not confirmed *yet* (retry may
        succeed); no code: the transaction is gone (dropped or conflicted).
        """

    def assign(self, outpoint: str, holder_pubkey: str, lock_height: int) -> str:
        """Move the ticket at ``outpoint`` to P2WSH(holder + club, CLTV lock_height).

        Returns the new outpoint (the ticket output is always vout 0).
        """

    def is_unspent(self, outpoint: str) -> bool:
        """Whether ``outpoint`` is unspent, counting mempool spends (API-11 gate check).

        Must answer fast (the gate waits); raises ChainError when it cannot tell.
        """

    def reissue(
        self, voided_outpoint: str, holder_pubkey: str | None, lock_height: int | None
    ) -> Reissued:
        """Mint one replacement output for a lost ticket; ``ChainError`` with
        ``code="output_spent"`` if the old output is already spent. With the
        holder key and lock height the old output must carry that ticket script."""


def lock_height_for(tip_height: int, now: float, ends_at: float) -> int:
    """CLTV height: the event's estimated end block plus ``LOCK_MARGIN_BLOCKS``."""
    remaining = max(0.0, ends_at - now)
    return tip_height + math.ceil(remaining / BLOCK_INTERVAL_S) + LOCK_MARGIN_BLOCKS
