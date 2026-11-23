"""CHAIN-13: numbered spend events on regtest, a restart in the middle, a late follow
and a reorg that happened while the feed was down."""

from __future__ import annotations

import pytest
from campus_tickets_chain.events import ChainEventFeed, EventJournal
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.move import TicketInput, build_move_psbt
from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.rpc import BitcoinRpc

pytestmark = pytest.mark.regtest


@pytest.fixture(scope="module")
def wallet(regtest) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{regtest.rpc_port}",
        user=regtest.user,
        password=regtest.password,
        wallet="miner",
    )


def mine(wallet, blocks=1) -> list[str]:
    return wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def pubkey(wallet) -> str:
    return wallet.call("getaddressinfo", wallet.call("getnewaddress", "", "bech32"))["pubkey"]


@pytest.fixture(scope="module")
def minted(wallet):
    club = pubkey(wallet)
    result = mint_tickets(wallet, club, 3)
    mine(wallet)
    return club, [OutPoint(result.txid, vout) for vout in range(3)]


def assign(wallet, club, outpoint: OutPoint) -> str:
    ticket = TicketInput.mint_output(str(outpoint), club, 1000)
    lock = wallet.call("getblockcount") + 288
    move = build_move_psbt(wallet, ticket, pubkey(wallet), club, lock, fee_rate_sat_vb=2)
    signed = wallet.call("walletprocesspsbt", move.base64)
    return wallet.call("sendrawtransaction", wallet.call("finalizepsbt", signed["psbt"])["hex"])


def test_feed_survives_restarts_follows_late_outputs_and_sees_reorgs(tmp_path, wallet, minted):
    club, (first, second, unwatched) = minted
    path = tmp_path / "chain-events.jsonl"

    feed = ChainEventFeed(wallet, EventJournal(path), outpoints=[first])
    txid = assign(wallet, club, first)
    assert [(e.seq, e.kind, e.spending_txid) for e in feed.poll()] == [(1, "mempool", txid)]
    del feed  # stopped before the block

    (block,) = mine(wallet)
    feed = ChainEventFeed(wallet, EventJournal(path))
    assert feed.resumed
    (confirmed,) = feed.poll()
    assert (confirmed.seq, confirmed.kind, confirmed.block_hash) == (2, "confirmed", block)
    assert feed.poll() == []  # not repeated

    # ``second`` only becomes interesting after the block spending it was scanned.
    late_txid = assign(wallet, club, second)
    assign(wallet, club, unwatched)
    (late_block,) = mine(wallet)
    assert feed.poll() == []
    (late,) = feed.follow([first, second])
    assert (late.seq, late.outpoint, late.spending_txid) == (3, second, late_txid)
    assert late.block_hash == late_block
    del feed

    wallet.call("invalidateblock", late_block)  # the late spend's block goes away while down
    try:
        feed = ChainEventFeed(wallet, EventJournal(path))
        events = feed.poll()
        assert [(e.seq, e.kind, e.outpoint) for e in events] == [
            (4, "reorged", second),
            (5, "mempool", second),
        ]
        assert [e.seq for e in EventJournal(path).read(0)] == [1, 2, 3, 4, 5]
        assert all(e.outpoint != unwatched for e in feed.read(0))
    finally:
        wallet.call("reconsiderblock", late_block)
