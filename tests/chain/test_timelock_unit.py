"""CHAIN-03: block height boundaries of the ticket timelock, without a node."""

from __future__ import annotations

import pytest
from campus_tickets_chain.psbt import SEQUENCE_FINAL, SEQUENCE_RBF, OutPoint, Tx, TxIn
from campus_tickets_chain.script import push_int
from campus_tickets_chain.ticket_script import (
    LOCKTIME_THRESHOLD,
    TicketScript,
    check_lock_height,
    lock_height_for,
)
from campus_tickets_chain.timelock import (
    TimelockError,
    blocks_until_open,
    first_spend_height,
    holder_only_locktime,
    holder_only_status,
    is_final,
)
from campus_tickets_chain.tx import TxOut
from campus_tickets_chain.witness import COOPERATIVE, HOLDER_ONLY, WitnessError, check_spend

HOLDER = bytes.fromhex("02" + "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
CLUB = bytes.fromhex("03" + "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5")
LOCK = 1_000


def script(lock: int = LOCK) -> TicketScript:
    return TicketScript(HOLDER, CLUB, lock)


def tx(locktime: int, sequence: int = SEQUENCE_RBF) -> Tx:
    return Tx(
        2, (TxIn(OutPoint("11" * 32, 0), b"", sequence),), (TxOut(700, b"\x00" * 22),), locktime
    )


# --- Finality and the opening height --------------------------------------------


@pytest.mark.parametrize(
    ("locktime", "block", "final"),
    [
        (0, 1, True),  # no lock time
        (LOCK, LOCK, False),  # a lock of L is not final in block L ...
        (LOCK, LOCK + 1, True),  # ... only from L + 1
        (LOCK - 1, LOCK, True),
        (LOCKTIME_THRESHOLD - 1, LOCKTIME_THRESHOLD - 1, False),
        (LOCKTIME_THRESHOLD - 1, LOCKTIME_THRESHOLD, True),
    ],
)
def test_is_final_follows_core_for_height_locks(locktime, block, final):
    assert is_final(locktime, block) is final


def test_is_final_refuses_timestamp_locks():
    with pytest.raises(ValueError, match="timestamp"):
        is_final(LOCKTIME_THRESHOLD, 10)


def test_first_spend_height_is_one_block_after_the_lock():
    assert first_spend_height(LOCK) == LOCK + 1
    assert first_spend_height(1) == 2
    assert first_spend_height(LOCKTIME_THRESHOLD - 1) == LOCKTIME_THRESHOLD
    with pytest.raises(ValueError):
        first_spend_height(0)


@pytest.mark.parametrize(
    ("tip", "left", "open_"),
    [
        (0, LOCK, False),
        (LOCK - 2, 2, False),
        (LOCK - 1, 1, False),
        (LOCK, 0, True),
        (LOCK + 1, 0, True),
    ],
)
def test_status_before_at_and_after_the_lock(tip, left, open_):
    status = holder_only_status(script(), tip)
    assert status.blocks_left == left == blocks_until_open(LOCK, tip)
    assert status.open is open_


def test_holder_only_locktime_is_the_tip_once_open():
    with pytest.raises(TimelockError, match="1 more block"):
        holder_only_locktime(script(), LOCK - 1)
    assert holder_only_locktime(script(), LOCK) == LOCK
    assert holder_only_locktime(script(), LOCK + 50) == LOCK + 50
    for tip in (LOCK, LOCK + 50):
        locktime = holder_only_locktime(script(), tip)
        check_spend(tx(locktime), 0, script(), HOLDER_ONLY)  # CLTV passes
        assert is_final(locktime, tip + 1)  # and the next block can include it


@pytest.mark.parametrize("tip", [-1, LOCKTIME_THRESHOLD, True, 1.5])
def test_tip_must_be_a_height(tip):
    with pytest.raises(ValueError):
        holder_only_status(script(), tip)


# --- check_spend at the edges -----------------------------------------------------


@pytest.mark.parametrize("locktime", [LOCK, LOCK + 1, LOCKTIME_THRESHOLD - 1])
def test_holder_only_accepts_lock_times_from_the_lock_height(locktime):
    check_spend(tx(locktime), 0, script(), HOLDER_ONLY)


@pytest.mark.parametrize("locktime", [0, 1, LOCK - 1])
def test_holder_only_rejects_lock_times_below_the_lock_height(locktime):
    with pytest.raises(WitnessError, match="below the ticket's lock height"):
        check_spend(tx(locktime), 0, script(), HOLDER_ONLY)


@pytest.mark.parametrize("locktime", [LOCKTIME_THRESHOLD, 0xFFFFFFFF])
def test_holder_only_rejects_timestamp_lock_times(locktime):
    with pytest.raises(WitnessError, match="timestamp"):
        check_spend(tx(locktime), 0, script(), HOLDER_ONLY)


@pytest.mark.parametrize("sequence", [0, 1, SEQUENCE_RBF, SEQUENCE_FINAL - 1])
def test_holder_only_accepts_every_non_final_sequence(sequence):
    check_spend(tx(LOCK, sequence), 0, script(), HOLDER_ONLY)


def test_holder_only_rejects_a_final_sequence():
    with pytest.raises(WitnessError, match="disables nLockTime"):
        check_spend(tx(LOCK, SEQUENCE_FINAL), 0, script(), HOLDER_ONLY)


@pytest.mark.parametrize("locktime", [0, LOCK - 1, LOCKTIME_THRESHOLD])
def test_cooperative_ignores_the_lock(locktime):
    check_spend(tx(locktime, SEQUENCE_FINAL), 0, script(), COOPERATIVE)


# --- Lock heights in the script -----------------------------------------------------


@pytest.mark.parametrize(
    ("height", "push"),
    [
        (1, "51"),  # OP_1
        (16, "60"),  # OP_16
        (17, "0111"),
        (127, "017f"),
        (128, "028000"),  # sign bit: one more byte
        (255, "02ff00"),
        (256, "020001"),
        (32_767, "02ff7f"),
        (32_768, "03008000"),
        (8_388_607, "03ffff7f"),
        (8_388_608, "0400008000"),
        (LOCKTIME_THRESHOLD - 1, "04ff64cd1d"),
    ],
)
def test_lock_height_pushes_are_minimal(height, push):
    assert push_int(height).hex() == push
    # The push sits right before OP_CHECKLOCKTIMEVERIFY OP_DROP in the ELSE branch.
    assert (bytes.fromhex(push) + bytes([0xB1, 0x75])) in script(height).witness_script


@pytest.mark.parametrize("height", [0, -1, LOCKTIME_THRESHOLD, True, 10.0])
def test_lock_height_must_be_a_block_height(height):
    with pytest.raises(ValueError):
        check_lock_height(height)
    with pytest.raises(ValueError):
        TicketScript(HOLDER, CLUB, height)


def test_lock_height_for_stays_below_the_timestamp_threshold():
    assert lock_height_for(LOCKTIME_THRESHOLD - 289) == LOCKTIME_THRESHOLD - 1
    with pytest.raises(ValueError):
        lock_height_for(LOCKTIME_THRESHOLD - 288)
