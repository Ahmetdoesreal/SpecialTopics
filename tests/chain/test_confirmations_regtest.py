"""CHAIN-06 on a real bitcoind (regtest): stuck mints, fee bumps, notices and a reorg.

A mint is made "stuck" with ``prioritisetransaction`` (a negative fee delta keeps
it out of the miner's blocks while it stays in the mempool), as a low fee would on
a busy signet. Ticket outputs pay a key of a separate wallet, so the shared miner
wallet never owns 1000-sat ticket coins.
"""

from __future__ import annotations

import json
from decimal import Decimal

import pytest
from campus_tickets_chain.confirmations import ConfirmationTracker
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.mint_notices import JsonlSink, MintMonitor
from campus_tickets_chain.rbf import RbfError, bump_fee
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.tx import p2wpkh_script

pytestmark = pytest.mark.regtest

HOLD_BACK = -1_000_000  # sat: the miner leaves the transaction out of its blocks


def rpc(regtest, wallet) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet=wallet,
    )


@pytest.fixture(scope="module")
def wallet(regtest) -> BitcoinRpc:
    return rpc(regtest, "miner")


@pytest.fixture(scope="module")
def club(regtest) -> BitcoinRpc:
    regtest.call("createwallet", "confirm-club")
    return rpc(regtest, "confirm-club")


@pytest.fixture(scope="module")
def club_pubkey(club) -> str:
    return club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]


def mine(wallet, blocks=1):
    return wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def stuck_mint(wallet, club_pubkey, count):
    result = mint_tickets(wallet, club_pubkey, count)
    wallet.call("prioritisetransaction", result.txid, 0, HOLD_BACK)
    return result


def test_a_stuck_mint_is_bumped_and_its_tickets_move_to_the_new_txid(regtest, wallet, club_pubkey):
    result = stuck_mint(wallet, club_pubkey, 12)
    tracker = ConfirmationTracker(wallet, stuck_after=2)
    tracker.track(result.txid, label="spring")
    assert [e.kind for e in tracker.poll()] == ["seen"]
    mine(wallet, 2)
    (stuck,) = tracker.poll()
    assert (stuck.kind, stuck.waited_blocks) == ("stuck", 2)
    assert result.txid in wallet.call("getrawmempool")

    bump = bump_fee(wallet, result.txid, fee_rate=6)
    assert bump.fee_rate == Decimal(6)
    assert bump.fee_sat > bump.original_fee_sat
    assert bump.kept_vouts == tuple(range(12))
    mempool = wallet.call("getrawmempool")
    assert bump.txid in mempool and result.txid not in mempool
    entry = wallet.call("getmempoolentry", bump.txid)
    assert Decimal(str(entry["fees"]["base"])) * 100_000_000 / entry["vsize"] >= 6
    (replaced,) = tracker.poll()
    assert (replaced.kind, replaced.replaced_by) == ("replaced", bump.txid)

    # Same outputs at the same vouts; only the change paid the difference.
    old = wallet.call("decoderawtransaction", result.hex)
    new = wallet.call("decoderawtransaction", bump.hex)
    assert [o["scriptPubKey"]["hex"] for o in new["vout"]] == [
        o["scriptPubKey"]["hex"] for o in old["vout"]
    ]
    change = result.change_vout
    paid = (old["vout"][change]["value"] - new["vout"][change]["value"]) * 100_000_000
    assert paid == bump.fee_sat - bump.original_fee_sat
    assert [i["txid"] for i in new["vin"]] == [i["txid"] for i in old["vin"]]

    tracker.track(bump.txid)
    mine(wallet)
    assert [e.kind for e in tracker.poll()] == ["confirmed", "final"]
    script = p2wpkh_script(bytes.fromhex(club_pubkey)).hex()
    for old_id, new_id in bump.moved.items():
        txid, vout = new_id.split(":")
        out = regtest.call("gettxout", txid, int(vout))
        assert out["scriptPubKey"]["hex"] == script
        assert out["value"] == pytest.approx(0.00001)
        old_txid, old_vout = old_id.split(":")
        assert regtest.call("gettxout", old_txid, int(old_vout)) is None
    assert wallet.call("gettransaction", result.txid)["confirmations"] < 0  # conflicted now


def test_the_monitor_bumps_a_stuck_mint_and_reports_the_final_ticket_ids(
    tmp_path, regtest, wallet, club_pubkey
):
    path = tmp_path / "notices.jsonl"
    notices = []
    monitor = MintMonitor(
        wallet,
        sinks=[notices.append, JsonlSink(path)],
        tracker=ConfirmationTracker(wallet, stuck_after=1, required=2),
        auto_bump=True,
    )
    result = stuck_mint(wallet, club_pubkey, 5)
    sent = monitor.add(result, event_id="caz-gecesi")
    assert sent.ticket_ids[0] == f"{result.txid}:0"
    monitor.poll()
    mine(wallet)
    stuck, bumped = monitor.poll()
    assert stuck.kind == "mint_stuck"
    assert bumped.kind == "mint_bumped", bumped.message
    new_txid = bumped.details["new_txid"]
    assert bumped.ticket_ids == tuple(f"{new_txid}:{v}" for v in range(5))
    assert monitor.following() == [new_txid]

    mine(wallet)
    kinds = [n.kind for n in monitor.poll()]
    assert kinds == ["mint_confirmed"]
    mine(wallet)
    (final,) = monitor.poll()
    assert final.kind == "mint_final"
    assert final.ticket_ids == bumped.ticket_ids
    for ticket in final.ticket_ids:
        txid, vout = ticket.split(":")
        assert regtest.call("gettxout", txid, int(vout)) is not None

    lines = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert [line["kind"] for line in lines] == [n.kind for n in notices]
    assert [line["kind"] for line in lines] == [
        "mint_sent",
        "mint_seen",
        "mint_stuck",
        "mint_bumped",
        "mint_confirmed",
        "mint_final",
    ]
    assert lines[3]["details"]["moved"][f"{result.txid}:4"] == f"{new_txid}:4"


def test_a_reorg_takes_the_confirmation_back(regtest, wallet, club_pubkey):
    result = mint_tickets(wallet, club_pubkey, 3)
    tracker = ConfirmationTracker(wallet, required=3)
    tracker.track(result.txid)
    (block,) = mine(wallet)
    assert [e.kind for e in tracker.poll()] == ["confirmed"]
    regtest.call("invalidateblock", block)
    try:
        reorged, seen = tracker.poll()
        assert reorged.kind == "reorged"
        assert seen.kind == "seen"  # back in the mempool
    finally:
        regtest.call("reconsiderblock", block)
    assert [e.kind for e in tracker.poll()] == ["confirmed"]
    mine(wallet, 2)
    assert [e.kind for e in tracker.poll()] == ["final"]


def test_a_transaction_with_someone_elses_input_cannot_be_bumped_by_the_club(regtest, wallet, club):
    """Like a transfer, which also needs the holder's signature."""
    club_address = club.call("getnewaddress", "", "bech32")
    funding = wallet.call("sendtoaddress", club_address, 0.001)
    mine(wallet)
    club_coin = next(u for u in club.call("listunspent") if u["txid"] == funding)
    mine_coin = next(u for u in wallet.call("listunspent") if u["amount"] > 1)
    change = wallet.call("getrawchangeaddress", "bech32")
    to = club.call("getnewaddress", "", "bech32")
    raw = wallet.call(
        "createrawtransaction",
        [
            {"txid": mine_coin["txid"], "vout": mine_coin["vout"]},
            {"txid": club_coin["txid"], "vout": club_coin["vout"]},
        ],
        [{to: 0.001}, {change: float(Decimal(str(mine_coin["amount"])) - Decimal("0.00001"))}],
    )
    half = wallet.call("signrawtransactionwithwallet", raw)
    full = club.call("signrawtransactionwithwallet", half["hex"])
    assert full["complete"]
    txid = wallet.call("sendrawtransaction", full["hex"])
    with pytest.raises(RbfError) as caught:
        bump_fee(wallet, txid, fee_rate=5)
    assert caught.value.code == "needs_other_signatures"
    assert txid in wallet.call("getrawmempool")  # nothing was replaced
    mine(wallet)
