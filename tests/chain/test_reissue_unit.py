"""CHAIN-14: checks around a replacement mint, with a scripted node."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.reissue import (
    Reissue,
    ReissueError,
    check_voidable,
    parse_outpoint,
    reissue_ticket,
)

TXID = "ab" * 32
SCRIPT = "0020" + "11" * 32


class Node:
    def __init__(self, txout):
        self.txout = txout
        self.calls = []

    def call(self, method, *params):
        self.calls.append((method, params))
        if method == "gettxout":
            return self.txout
        raise AssertionError(f"unexpected call {method}")


def txout(value="0.00001000", script=SCRIPT):
    return {"value": Decimal(value), "scriptPubKey": {"hex": script}}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (f"{TXID}:0", (TXID, 0)),
        (f"{TXID.upper()}:12", (TXID, 12)),
        (f"{TXID}:4294967295", (TXID, 2**32 - 1)),
    ],
)
def test_parse_outpoint(text, expected):
    assert parse_outpoint(text) == expected


@pytest.mark.parametrize(
    "text", ["", "ab:0", f"{TXID}", f"{TXID}:-1", f"{TXID}:4294967296", f"{TXID}:x"]
)
def test_parse_outpoint_rejects(text):
    with pytest.raises(ValueError):
        parse_outpoint(text)


def test_an_unspent_ticket_output_can_be_voided():
    node = Node(txout())
    check_voidable(node, f"{TXID}:1", script_pubkey_hex=SCRIPT.upper())
    assert node.calls == [("gettxout", (TXID, 1, True))]  # mempool spends count


@pytest.mark.parametrize(
    ("out", "script", "code"),
    [
        (None, None, "output_spent"),
        (txout("0.00002"), None, "not_a_ticket"),
        (txout(), "0020" + "22" * 32, "script_mismatch"),
    ],
)
def test_outputs_that_cannot_be_voided(out, script, code):
    with pytest.raises(ReissueError) as caught:
        check_voidable(Node(out), f"{TXID}:0", script_pubkey_hex=script)
    assert caught.value.code == code


def test_nothing_is_minted_when_the_check_fails():
    node = Node(None)
    with pytest.raises(ReissueError):
        reissue_ticket(node, "02" + "33" * 32, f"{TXID}:0")
    assert [m for m, _ in node.calls] == ["gettxout"]


def test_result_shape():
    result = Reissue("cd" * 32, 0, f"{TXID}:3", 300, "00", True)
    assert result.replacement_outpoint == f"{'cd' * 32}:0"
    assert result.as_dict() == {
        "replacement_txid": "cd" * 32,
        "replacement_vout": 0,
        "voided_outpoint": f"{TXID}:3",
    }
