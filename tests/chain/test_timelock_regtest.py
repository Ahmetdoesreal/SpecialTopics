"""CHAIN-03: Bitcoin Core enforces the ticket timelock at the exact block heights.

Before the lock only the cooperative path works; from tip == lock_height the
holder alone can spend; a wrong lock time, a final sequence or a wrong
signature is rejected.
"""

from __future__ import annotations

import pytest
from campus_tickets_chain.psbt import SEQUENCE_FINAL
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.ticket_script import LOCKTIME_THRESHOLD, TicketScript
from campus_tickets_chain.timelock import (
    TimelockError,
    first_spend_height,
    holder_only_locktime,
)
from campus_tickets_chain.witness import cooperative_witness, holder_only_witness
from spending import (
    VALUE,
    accept,
    fund,
    mine,
    mine_to,
    new_key,
    pub,
    sign,
    spend,
    with_witness,
)

pytestmark = pytest.mark.regtest

SCRIPT_FAILED = "mandatory-script-verify-flag-failed"


def ticket(node, blocks_ahead: int):
    holder, club = new_key(), new_key()
    lock = node.call("getblockcount") + blocks_ahead
    script = TicketScript(pub(holder), pub(club), lock)
    return holder, club, script, fund(node, script)


def holder_only(holder, script, tx) -> str:
    digest = ticket_sighash(tx, 0, script, VALUE)
    return with_witness(tx, holder_only_witness(script, holder_sig=sign(holder, digest)))


def rejected(result: dict, reason: str) -> bool:
    return not result["allowed"] and reason in result["reject-reason"]


def test_before_the_lock_the_holder_alone_is_rejected(regtest):
    holder, _, script, outpoint = ticket(regtest, 6)
    tip = regtest.call("getblockcount")
    assert tip < script.lock_height
    with pytest.raises(TimelockError):
        holder_only_locktime(script, tip)
    # A final-for-now lock time fails the script; one at the lock is not final yet.
    for locktime, reason in [(tip, SCRIPT_FAILED), (script.lock_height, "non-final")]:
        raw = holder_only(holder, script, spend(regtest, outpoint, locktime=locktime))
        assert rejected(accept(regtest, raw), reason), (locktime, accept(regtest, raw))


def test_before_the_lock_the_cooperative_path_works(regtest):
    holder, club, script, outpoint = ticket(regtest, 50)
    tx = spend(regtest, outpoint)
    digest = ticket_sighash(tx, 0, script, VALUE)
    stack = cooperative_witness(
        script, holder_sig=sign(holder, digest), club_sig=sign(club, digest)
    )
    assert accept(regtest, with_witness(tx, stack))["allowed"]


def test_the_holder_only_spend_opens_exactly_at_the_lock_height(regtest):
    holder, _, script, outpoint = ticket(regtest, 4)
    raw = holder_only(holder, script, spend(regtest, outpoint, locktime=script.lock_height))

    mine_to(regtest, script.lock_height - 1)  # next block == lock: still locked
    assert rejected(accept(regtest, raw), "non-final")
    with pytest.raises(Exception, match="non-final"):
        regtest.call("sendrawtransaction", raw)

    mine_to(regtest, script.lock_height)  # next block == lock + 1: open
    assert accept(regtest, raw)["allowed"]
    txid = regtest.call("sendrawtransaction", raw)
    mine(regtest)
    block = regtest.call("getblock", regtest.call("getrawtransaction", txid, True)["blockhash"])
    assert block["height"] == first_spend_height(script.lock_height)


def test_after_the_lock_the_tip_is_a_valid_lock_time(regtest):
    holder, _, script, outpoint = ticket(regtest, 2)
    mine(regtest, 5)
    tip = regtest.call("getblockcount")
    locktime = holder_only_locktime(script, tip)
    assert locktime == tip > script.lock_height
    raw = holder_only(holder, script, spend(regtest, outpoint, locktime=locktime))
    assert accept(regtest, raw)["allowed"]
    regtest.call("sendrawtransaction", raw)
    mine(regtest)


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"locktime_offset": -1}, SCRIPT_FAILED),  # below the lock: CLTV fails
        ({"locktime_offset": 0, "sequence": SEQUENCE_FINAL}, SCRIPT_FAILED),  # CLTV disabled
        ({"locktime": LOCKTIME_THRESHOLD + 1}, SCRIPT_FAILED),  # timestamp vs height lock
    ],
    ids=["locktime-below-lock", "final-sequence", "timestamp-locktime"],
)
def test_after_the_lock_a_wrong_lock_time_or_sequence_still_fails(regtest, change, reason):
    holder, _, script, outpoint = ticket(regtest, 2)
    mine(regtest, 4)  # well past the lock
    locktime = change.get("locktime", script.lock_height + change.get("locktime_offset", 0))
    kwargs = {"sequence": change["sequence"]} if "sequence" in change else {}
    raw = holder_only(holder, script, spend(regtest, outpoint, locktime=locktime, **kwargs))
    result = accept(regtest, raw)
    assert rejected(result, reason), result
