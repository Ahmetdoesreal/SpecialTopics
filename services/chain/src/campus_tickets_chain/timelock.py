"""When the holder-only path of a ticket opens (CHAIN-03).

The ticket script's ELSE branch is ``<lock_height> OP_CHECKLOCKTIMEVERIFY``.
Two rules decide when a holder-only spend can be mined:

- **Script (BIP65).** CLTV passes when the spending input's ``nSequence`` is
  not ``0xffffffff``, the transaction's ``nLockTime`` is a block height (below
  500 000 000, like ``lock_height``) and ``nLockTime >= lock_height``.
- **Finality.** A transaction with ``nLockTime = L`` (a height) can only be in
  a block of height ``> L``. With ``nLockTime = lock_height`` the earliest block
  is therefore ``lock_height + 1``: once the tip *is* ``lock_height``, the spend
  is accepted into the mempool for the next block.

So "after the lock" means ``tip >= lock_height``. Before that the node answers
``non-final`` (nLockTime too high for the tip) or the script fails (nLockTime
below the lock). ``holder_only_locktime`` picks the nLockTime a wallet should
use: the current tip, which is ``>= lock_height`` and final for the next block
(the same anti fee sniping choice Bitcoin Core's wallet makes).
"""

from __future__ import annotations

from dataclasses import dataclass

from campus_tickets_chain.ticket_script import LOCKTIME_THRESHOLD, TicketScript, check_lock_height


class TimelockError(ValueError):
    """The holder-only path is not open yet at this height."""


def _height(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < LOCKTIME_THRESHOLD:
        raise ValueError(f"{name} must be a block height in 0..{LOCKTIME_THRESHOLD - 1}")
    return value


def is_final(locktime: int, block_height: int) -> bool:
    """Bitcoin Core's IsFinalTx for a height lock and non-final sequences.

    ``block_height`` is the height of the block the transaction would be in
    (mempool acceptance uses tip + 1).
    """
    if locktime == 0:
        return True
    if locktime >= LOCKTIME_THRESHOLD:
        raise ValueError("timestamp lock times are not used for tickets")
    return locktime < block_height


def first_spend_height(lock_height: int) -> int:
    """Lowest block height that can contain a holder-only spend."""
    return check_lock_height(lock_height) + 1


def blocks_until_open(lock_height: int, tip_height: int) -> int:
    """Blocks still to be mined before the holder-only spend is accepted (0 = now)."""
    return max(0, check_lock_height(lock_height) - _height(tip_height, "tip_height"))


@dataclass(frozen=True)
class HolderOnlyStatus:
    lock_height: int
    tip_height: int

    @property
    def open(self) -> bool:
        return self.tip_height >= self.lock_height

    @property
    def blocks_left(self) -> int:
        return blocks_until_open(self.lock_height, self.tip_height)


def holder_only_status(script: TicketScript, tip_height: int) -> HolderOnlyStatus:
    return HolderOnlyStatus(script.lock_height, _height(tip_height, "tip_height"))


def holder_only_locktime(script: TicketScript, tip_height: int) -> int:
    """nLockTime for a holder-only spend broadcast at ``tip_height``.

    The tip itself: at least ``lock_height`` (CLTV passes) and below the next
    block's height (final). Raises TimelockError while the path is still closed.
    """
    status = holder_only_status(script, tip_height)
    if not status.open:
        raise TimelockError(
            f"the holder-only path opens at block {script.lock_height}: "
            f"{status.blocks_left} more block(s) after tip {tip_height}"
        )
    return tip_height
