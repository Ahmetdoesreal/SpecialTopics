"""Chain access for the API.

v1 talks to a ``ChainClient``; ``MockChain`` is the in-process stand-in used by
tests and the demo stack. API-05 plugs in the real services/chain client
(``mint_tickets`` / PSBT assignment) behind the same interface.
"""

from campus_tickets_api.chain.client import (
    BLOCK_INTERVAL_S,
    LOCK_MARGIN_BLOCKS,
    ChainClient,
    ChainError,
    MintedOutputs,
    lock_height_for,
)
from campus_tickets_api.chain.mock import MockChain

__all__ = [
    "BLOCK_INTERVAL_S",
    "LOCK_MARGIN_BLOCKS",
    "ChainClient",
    "ChainError",
    "MintedOutputs",
    "MockChain",
    "lock_height_for",
]
