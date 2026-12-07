"""Chain access for the API.

The API talks to a ``ChainClient``. ``MockChain`` is the in-process stand-in
used by tests and the demo stack; ``BitcoindChain`` (API-05) is the real one,
services/chain against the club wallet. ``chain_from_env`` picks between them.
"""

from campus_tickets_api.chain.bitcoind import BitcoindChain, chain_from_env
from campus_tickets_api.chain.client import (
    BLOCK_INTERVAL_S,
    LOCK_MARGIN_BLOCKS,
    PSBT_REFUSALS,
    BlockSummary,
    ChainClient,
    ChainError,
    ChainTip,
    MintedOutputs,
    NetworkStatus,
    PeerTip,
    PendingMove,
    Reissued,
    TransferPsbt,
    lock_height_for,
)
from campus_tickets_api.chain.mock import MockChain

__all__ = [
    "BLOCK_INTERVAL_S",
    "BlockSummary",
    "BitcoindChain",
    "LOCK_MARGIN_BLOCKS",
    "ChainClient",
    "ChainTip",
    "ChainError",
    "MintedOutputs",
    "MockChain",
    "NetworkStatus",
    "PeerTip",
    "PendingMove",
    "PSBT_REFUSALS",
    "Reissued",
    "TransferPsbt",
    "chain_from_env",
    "lock_height_for",
]
