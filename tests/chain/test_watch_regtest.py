"""CHAIN-12: spends of ticket outputs seen in the mempool, in blocks and across a reorg."""

from __future__ import annotations

import threading

import pytest
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.move import TicketInput, build_move_psbt
from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.watch import SpendWatcher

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
    result = mint_tickets(wallet, club, 4)
    mine(wallet)
    return club, result


def assign(wallet, club, outpoint, fee_rate=2) -> str:
    ticket = TicketInput.mint_output(outpoint, club, 1000)
    lock = wallet.call("getblockcount") + 288
    move = build_move_psbt(wallet, ticket, pubkey(wallet), club, lock, fee_rate_sat_vb=fee_rate)
    signed = wallet.call("walletprocesspsbt", move.base64)
    final = wallet.call("finalizepsbt", signed["psbt"])
    return wallet.call("sendrawtransaction", final["hex"])


def test_mempool_then_confirmed(wallet, minted):
    club, result = minted
    watched = OutPoint(result.txid, 0)
    other = OutPoint(result.txid, 1)
    watcher = SpendWatcher(wallet, [watched, other])
    assert watcher.poll() == []

    txid = assign(wallet, club, str(watched))
    (seen,) = watcher.poll()
    assert (seen.kind, seen.outpoint, seen.spending_txid) == ("mempool", watched, txid)
    assert watcher.poll() == []  # reported once

    (block_hash,) = mine(wallet)
    (confirmed,) = watcher.poll()
    assert confirmed.kind == "confirmed" and confirmed.spending_txid == txid
    assert confirmed.block_hash == block_hash
    assert confirmed.block_height == wallet.call("getblockcount")
    assert watcher.confirmed_spend(watched) == confirmed
    assert watcher.confirmed_spend(other) is None


def test_reorg_reverts_and_the_spend_confirms_again(regtest, wallet, minted):
    club, result = minted
    watched = OutPoint(result.txid, 2)
    watcher = SpendWatcher(wallet, [watched])
    txid = assign(wallet, club, str(watched))
    (block_hash,) = mine(wallet)
    kinds = [e.kind for e in watcher.poll()]
    assert kinds == ["confirmed"]  # mempool and block in one poll: the block wins

    regtest.call("invalidateblock", block_hash)  # the spend falls back to the mempool
    events = watcher.poll()
    assert [(e.kind, e.spending_txid) for e in events] == [("reorged", txid), ("mempool", txid)]
    assert watcher.confirmed_spend(watched) is None

    regtest.call("reconsiderblock", block_hash)
    (again,) = watcher.poll()
    assert (again.kind, again.block_hash) == ("confirmed", block_hash)


def test_spends_before_the_watcher_are_found_from_start_height(wallet, minted):
    club, result = minted
    watched = OutPoint(result.txid, 3)
    height = wallet.call("getblockcount") + 1
    txid = assign(wallet, club, str(watched))
    mine(wallet, 2)
    late = SpendWatcher(wallet, [watched])  # starts at the tip: the spend is behind it
    assert late.poll() == []
    rescanning = SpendWatcher(wallet, [watched], start_height=height)
    (found,) = rescanning.poll()
    assert (found.kind, found.spending_txid, found.block_height) == ("confirmed", txid, height)


def test_run_delivers_events_until_stopped(wallet):
    watcher = SpendWatcher(wallet)
    stop = threading.Event()
    polls = []

    def sleep(_seconds):
        polls.append(1)
        if len(polls) == 3:
            stop.set()

    watcher.run(lambda event: None, interval_s=0, stop=stop, sleep=sleep)
    assert len(polls) == 3
