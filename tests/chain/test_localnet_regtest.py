"""CHAIN-15: four independent regtest nodes agree on one chain over P2P.

A payment sent from the club's node reaches the other nodes by relay, the block
that confirms it is mined on the campus node, and a gate node reads the output
through its own REST interface, without asking the club's node.
"""

import json
import socket
import urllib.request

import pytest
from campus_tickets_chain import localnet

pytestmark = pytest.mark.regtest


def _free_base(count: int) -> int:
    """A run of ``count`` free consecutive ports."""
    for base in range(28000, 60000, 37):
        try:
            sockets = []
            for port in range(base, base + count):
                s = socket.socket()
                s.bind(("127.0.0.1", port))
                sockets.append(s)
        except OSError:
            continue
        finally:
            for s in sockets:
                s.close()
        if len(sockets) == count:
            return base
    raise RuntimeError("no free ports")


@pytest.fixture(scope="module")
def network(tmp_path_factory):
    binary = localnet.find_bitcoind()
    if binary is None:
        pytest.skip("bitcoind not found (set BITCOIND or install Bitcoin Core 29.0)")
    base = _free_base(8)
    nodes = localnet.plan(tmp_path_factory.mktemp("localnet"), base_rpc=base, base_p2p=base + 4)
    net = localnet.Network(nodes, binary)
    try:
        net.start()
        api_env = localnet.bootstrap(nodes)
        yield nodes, api_env
    finally:
        net.stop()


def rest(node, path):
    with urllib.request.urlopen(f"{node.rest_url}/{path}", timeout=10) as response:
        return json.load(response)


def test_every_node_sees_every_other_node(network):
    nodes, _ = network
    for row in localnet.describe(nodes):
        assert row["reachable"] and row["peers"] >= len(nodes) - 1


def test_the_club_wallet_is_funded_and_its_key_is_given_to_the_api(network):
    nodes, api_env = network
    club = nodes[0].rpc(wallet="club")
    assert club.call("getbalances")["mine"]["trusted"] >= localnet.CLUB_FUNDING_BTC - 0.01
    assert api_env["BITCOIND_RPC_URL"] == nodes[0].rpc_url
    assert len(api_env["CLUB_PUBKEY"]) == 66


def test_a_club_payment_is_relayed_mined_elsewhere_and_read_on_a_gate_node(network):
    nodes, _ = network
    club_node, gate, _, campus = nodes
    club = club_node.rpc(wallet="club")
    txid = club.call("sendtoaddress", club.call("getnewaddress", "", "bech32"), 0.001)
    # Relayed: the campus node (the miner) has it in its mempool before any block.
    localnet.wait_for(lambda: txid in campus.rpc().call("getrawmempool"), 30, "relay to the miner")
    [block] = localnet.mine(campus)
    height = localnet.wait_in_sync(nodes)
    # The gate node answers from its own copy of the chain.
    tx = rest(gate, f"tx/{txid}.json")
    assert tx["blockhash"] == block
    vout = next(o["n"] for o in tx["vout"] if abs(o["value"] - 0.001) < 1e-9)
    utxos = rest(gate, f"getutxos/checkmempool/{txid}-{vout}.json")
    assert utxos["chainHeight"] == height and utxos["utxos"][0]["height"] == height
    assert utxos["bitmap"] == "1"
