"""DATA-05 on a real node: the CHAIN-12 watcher's events keep the store current."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.mint import mint_tickets
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.watch import SpendWatcher
from campus_tickets_data import TicketOutputRepository, TicketStore, UtxoSync
from campus_tickets_data.provenance import ProvenanceLog
from campus_tickets_data.utxo_sync import REORG_DEPTH
from campus_tickets_model.iri import Outpoint, event_iri
from rdflib import URIRef

pytestmark = [
    pytest.mark.regtest,
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
]

ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE = "02" + "11" * 32


def rpc(node, wallet=None) -> BitcoinRpc:
    return BitcoinRpc(
        f"http://127.0.0.1:{node.rpc_port}", user=node.user, password=node.password, wallet=wallet
    )


@pytest.fixture(scope="module")
def club(regtest) -> BitcoinRpc:
    """The club wallet, funded by the miner; ticket outputs are its coins."""
    regtest.call("createwallet", "club")
    club = rpc(regtest, "club")
    miner = rpc(regtest, "miner")
    miner.call("sendtoaddress", club.call("getnewaddress", "", "bech32"), 1)
    miner.call("generatetoaddress", 1, miner.call("getnewaddress"))
    return club


def mine(node, blocks=1):
    node.call("generatetoaddress", blocks, node.call("getnewaddress", wallet="miner"))


def move_output(club: BitcoinRpc, outpoint: Outpoint) -> tuple[str, str]:
    """Spend one ticket output to a new club address (stand-in for an assignment)."""
    raw = club.call(
        "createrawtransaction",
        [{"txid": outpoint.txid, "vout": outpoint.vout}],
        [{club.call("getnewaddress", "", "bech32"): Decimal("0.00000800")}],
    )
    signed = club.call("signrawtransactionwithwallet", raw)
    assert signed["complete"], signed
    return club.call("decoderawtransaction", signed["hex"])["txid"], signed["hex"]


def test_the_store_follows_the_chain(regtest, club):
    pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    start = regtest.call("getblockcount") + 1
    minted = mint_tickets(club, pubkey, 3, fee_rate_sat_vb=2)
    mine(regtest)

    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(minted.txid, minted.ticket_vouts, organizer=ORG, event=EVENT)
    sync = UtxoSync(store)
    watcher = SpendWatcher(rpc(regtest), start_height=start)
    assert sync.sync_once(watcher) == []
    ticket0, ticket1 = Outpoint(minted.txid, 0), Outpoint(minted.txid, 1)
    assert {str(ticket0), str(ticket1)} <= {str(o) for o in watcher.watched}

    # 1. A recorded move: written to the store first, then broadcast and mined.
    txid, raw = move_output(club, ticket0)
    log.record_move(
        "assignment", txid, mint_outpoint=ticket0, spent=ticket0, vout=0, holder_pubkey=ALICE
    )
    regtest.call("sendrawtransaction", raw)
    (pending,) = sync.sync_once(watcher)
    assert (pending.action, pending.spending_txid) == ("pending", txid)
    mine(regtest)
    (done,) = sync.sync_once(watcher)
    assert done.action == "confirmed"
    assert done.current == Outpoint(txid, 0)
    assert sync.state(ticket0).block_height == regtest.call("getblockcount")
    assert str(Outpoint(txid, 0)) in {str(o) for o in watcher.watched}
    # Still watched while the confirmation is shallow, so a reorg would be seen.
    assert str(ticket0) in {str(o) for o in watcher.watched}

    # 2. A spend nobody recorded: the ticket output is marked spent externally.
    sweep, raw = move_output(club, ticket1)
    regtest.call("sendrawtransaction", raw)
    mine(regtest)
    results = sync.sync_once(watcher)
    assert [r.action for r in results] == ["external_spend"]
    outputs = TicketOutputRepository(store)
    assert outputs.spent_by(ticket1) == sweep
    assert ticket1 not in [r.outpoint for r in outputs.unspent()]

    # 3. The block with the sweep is reorged away: the external spend is undone and
    #    the sweep, back in the mempool, shows as pending again.
    regtest.call("invalidateblock", regtest.call("getbestblockhash"))
    results = sync.sync_once(watcher)
    assert [r.action for r in results] == ["reorged", "pending"]
    assert outputs.spent_by(ticket1) is None
    assert sync.state(ticket1).status == "pending"
    mine(regtest)
    assert [r.action for r in sync.sync_once(watcher)] == ["external_spend"]

    # 4. Once the spends are REORG_DEPTH blocks deep the old outputs are dropped.
    mine(regtest, REORG_DEPTH)
    assert sync.sync_once(watcher) == []
    watched = {str(o) for o in watcher.watched}
    assert str(ticket0) not in watched and str(ticket1) not in watched
    assert str(Outpoint(txid, 0)) in watched
