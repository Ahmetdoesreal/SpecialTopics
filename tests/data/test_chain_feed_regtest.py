"""CHAIN-13 on a real node: the store follows the chain service's journalled events,
including a move's output spent before the sync asked about it, across restarts."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.events import ChainEventFeed, EventJournal
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_data import TicketOutputRepository, TicketStore, UtxoSync
from campus_tickets_data.provenance import ProvenanceLog
from campus_tickets_model.iri import Outpoint, event_iri
from rdflib import URIRef
from test_utxo_sync_regtest import mine, rpc

pytestmark = [
    pytest.mark.regtest,
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
]

ORG = URIRef("https://campus-tickets.example/org/music-club")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32


def move_output(club, outpoint: Outpoint, value_sat: int) -> tuple[str, str]:
    """Spend one ticket output to a new club address (stand-in for a move)."""
    raw = club.call(
        "createrawtransaction",
        [{"txid": outpoint.txid, "vout": outpoint.vout}],
        [{club.call("getnewaddress", "", "bech32"): Decimal(value_sat) / 100_000_000}],
    )
    signed = club.call("signrawtransactionwithwallet", raw)
    assert signed["complete"], signed
    return club.call("decoderawtransaction", signed["hex"])["txid"], signed["hex"]


@pytest.fixture(scope="module")
def club(regtest):
    regtest.call("createwallet", "feed-club")
    club = rpc(regtest, "feed-club")
    miner = rpc(regtest, "miner")
    miner.call("sendtoaddress", club.call("getnewaddress", "", "bech32"), 1)
    miner.call("generatetoaddress", 1, miner.call("getnewaddress"))
    return club


def test_store_follows_journalled_events_across_restarts(tmp_path, regtest, club):
    pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    minted = mint_tickets(club, pubkey, 2, fee_rate_sat_vb=2)
    mine(regtest)
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(minted.txid, minted.ticket_vouts, organizer=ORG, event=event_iri("bahar"))
    ticket0 = Outpoint(minted.txid, 0)

    journal = tmp_path / "chain-events.jsonl"
    feed = ChainEventFeed(rpc(regtest), EventJournal(journal))
    sync = UtxoSync(store)
    assert sync.consume(feed) == []  # tells the feed what to watch
    assert {str(o) for o in feed.watcher.watched} == {str(ticket0), f"{minted.txid}:1"}

    # An assignment and, right after it, a transfer of the new output: both recorded,
    # broadcast and mined in one block before the sync runs again.
    assign, raw = move_output(club, ticket0, 800)
    log.record_move(
        "assignment", assign, mint_outpoint=ticket0, spent=ticket0, vout=0, holder_pubkey=ALICE
    )
    regtest.call("sendrawtransaction", raw)
    transfer, raw = move_output(club, Outpoint(assign, 0), 600)
    log.record_move(
        "transfer",
        transfer,
        mint_outpoint=ticket0,
        spent=Outpoint(assign, 0),
        vout=0,
        holder_pubkey=BOB,
    )
    regtest.call("sendrawtransaction", raw)
    mine(regtest)
    feed.poll()  # scans the block; only the assignment's input was watched then
    del feed

    feed = ChainEventFeed(rpc(regtest), EventJournal(journal))  # the chain service restarted
    results = UtxoSync(store).consume(feed, tip_height=regtest.call("getblockcount"))
    assert [(r.action, r.spending_txid) for r in results] == [
        ("confirmed", assign),
        ("confirmed", transfer),  # found in the already scanned block by ``follow``
    ]
    assert results[-1].current == Outpoint(transfer, 0)
    outputs = TicketOutputRepository(store)
    assert outputs.spent_by(Outpoint(assign, 0)) == transfer
    cursor = UtxoSync(store).cursor()
    assert cursor == feed.last_seq

    restarted = UtxoSync(store)  # the store sync restarted: nothing is applied twice
    feed.poll()
    assert restarted.consume(feed) == []
    assert restarted.cursor() == cursor
