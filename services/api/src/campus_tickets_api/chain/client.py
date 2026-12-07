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

    ``code="broadcast_unknown"`` (API-06): the move was signed and sent, but the
    node never answered, so it may or may not have it. ``pending`` then holds
    the signed transaction; the caller keeps it and finishes with
    ``resume_move`` instead of building a second move that would spend the
    same ticket output.
    """

    def __init__(
        self, message: str, *, code: str | None = None, pending: PendingMove | None = None
    ) -> None:
        super().__init__(message)
        self.code = code
        self.pending = pending


@dataclass(frozen=True)
class PendingMove:
    """A signed move whose broadcast outcome is unknown (API-06).

    ``raw`` is what ``resume_move`` sends again (the transaction hex for
    bitcoind); sending the same transaction twice is harmless.
    """

    txid: str
    raw: str
    outpoint: str  # where the ticket lands, ``txid:0``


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


@dataclass(frozen=True)
class TransferPsbt:
    """An unsigned transfer move (CHAIN-07) for the current holder to sign.

    ``txid`` is fixed before signing (segwit); the ticket lands at ``txid:0``.
    """

    psbt: str
    txid: str


# ChainError codes from complete_transfer that mean "the PSBT is wrong" (422 for the
# caller), as opposed to the chain failing (502).
PSBT_REFUSALS = frozenset(
    {
        "invalid_psbt",
        "not_this_move",
        "holder_signature_missing",
        "bad_holder_signature",
        "already_signed",
        "fee_too_high",
    }
)


@dataclass(frozen=True)
class BlockSummary:
    """One recent block as the panel's block strip shows it (API-15)."""

    height: int
    hash: str
    time: int
    tx_count: int


@dataclass(frozen=True)
class PeerTip:
    """One peer of the API's node and the last block it shares with it (API-16).

    ``name`` is the role from the peer's user agent comment (``gate-north``), or
    its address when the peer gives none.
    """

    name: str
    address: str
    agent: str
    height: int
    inbound: bool
    ping_ms: int | None


@dataclass(frozen=True)
class ChainTip:
    """One tip of a branch the API's node knows (API-17), from ``getchaintips``.

    ``status`` is bitcoind's: ``active`` for the chain the node follows,
    ``valid-fork`` for a fully checked branch it left, ``valid-headers`` and
    ``headers-only`` for branches it has (only) the headers of, ``invalid`` for a
    branch it rejected. ``branch_length`` is how many blocks the branch has
    since it split from the active chain (0 for the active tip).
    """

    height: int
    hash: str
    branch_length: int
    status: str


def peer_name(subver: str, address: str) -> str:
    """The role a localnet node puts in its user agent: ``/Satoshi:29.0.0(gate-north)/``."""
    start, end = subver.rfind("("), subver.rfind(")")
    if 0 <= start < end:
        comment = subver[start + 1 : end].split(";")[0].strip()
        if comment:
            return comment
    return address


@dataclass(frozen=True)
class NetworkStatus:
    """What the API's node sees of the network (API-15): ``GET /chain/status``."""

    network: str
    node: str
    height: int
    tip: str
    peers: int
    mempool: int
    blocks: tuple[BlockSummary, ...]
    peer_tips: tuple[PeerTip, ...] = ()
    chain_tips: tuple[ChainTip, ...] = ()


RECENT_BLOCKS = 8


class ChainClient(Protocol):
    club_pubkey: str
    """The club's compressed public key (hex): the co-signer of every ticket script."""

    def tip_height(self) -> int:
        """Current best block height."""

    def network_status(self) -> NetworkStatus:
        """Network, tip, peers, mempool size and the last few blocks of the API's node."""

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

    def resume_move(self, pending: PendingMove) -> str:
        """Send a move whose broadcast outcome was unknown again; its outpoint if the
        node has it now (API-06).

        ``code="broadcast_unknown"``: still no answer, keep ``pending``.
        ``code="move_refused"``: the node will not take it (an input was spent
        elsewhere); its inputs are released and a fresh move may be built.
        """

    def is_unspent(self, outpoint: str) -> bool:
        """Whether ``outpoint`` is unspent, counting mempool spends (API-11 gate check).

        Must answer fast (the gate waits); raises ChainError when it cannot tell.
        """

    def build_transfer(
        self, outpoint: str, holder_pubkey: str, lock_height: int, to_pubkey: str
    ) -> TransferPsbt:
        """The PSBT that moves the ticket at ``outpoint`` to ``to_pubkey`` (API-08).

        The club wallet adds and locks the fee inputs; the new output keeps the
        ticket's ``lock_height``.
        """

    def complete_transfer(
        self,
        psbt: str,
        outpoint: str,
        holder_pubkey: str,
        lock_height: int,
        to_pubkey: str,
        *,
        broadcast: bool = True,
    ) -> str:
        """Check the holder-signed PSBT, co-sign, finalize, and broadcast if asked.

        Returns the new ticket outpoint (``txid:0``). A PSBT that is not the
        expected move or lacks a valid holder signature raises ChainError with a
        code in ``PSBT_REFUSALS``; ``broadcast=False`` only checks (flagged transfers).
        """

    def release_transfer(self, psbt: str) -> None:
        """Unlock the fee inputs of a transfer that will not be broadcast."""

    def broadcast(self, tx_hex: str) -> str:
        """Send a complete, signed transaction (the holder's souvenir spend, WALLET-14).

        Returns its txid. ``code="output_spent"`` if an input is already spent,
        ``code="tx_refused"`` if the node will not take it.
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
