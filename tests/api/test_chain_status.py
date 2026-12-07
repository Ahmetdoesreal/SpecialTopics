"""API-15: GET /chain/status, the API's node as the panel's network bar shows it."""

from __future__ import annotations

import pytest
from campus_tickets_api.app import create_app
from campus_tickets_api.chain import BitcoindChain, ChainError, MockChain
from campus_tickets_api.chain.client import peer_name
from fastapi.testclient import TestClient
from openapi_schemas import component

SCHEMA = component("ChainStatus")


def status_of(chain) -> TestClient:
    return TestClient(create_app(chain=chain))


def test_the_mock_reports_one_node_and_recent_blocks_newest_first():
    response = status_of(MockChain(height=120)).get("/chain/status")
    assert response.status_code == 200
    body = response.json()
    assert not list(SCHEMA.iter_errors(body))
    assert (body["network"], body["node"], body["height"], body["peers"]) == (
        "mock",
        "mock",
        120,
        0,
    )
    assert [b["height"] for b in body["blocks"]] == list(range(120, 112, -1))
    assert body["tip"] == body["blocks"][0]["hash"]


def test_a_short_chain_lists_only_the_blocks_it_has():
    body = status_of(MockChain(height=2)).get("/chain/status").json()
    assert [b["height"] for b in body["blocks"]] == [2, 1, 0]


def test_the_route_needs_no_token():
    client = TestClient(create_app(chain=MockChain()))
    assert client.get("/chain/status").status_code == 200


class _DownNode:
    def network_status(self):
        raise ChainError("node unreachable")


def test_a_node_that_does_not_answer_is_a_chain_error():
    response = status_of(_DownNode()).get("/chain/status")
    assert response.status_code == 502
    assert response.json()["code"] == "chain_error"


class _CannedNode:
    """Answers the status reads with fixed values, as a two-peer node would."""

    ANSWERS = {
        "getblockchaininfo": {"blocks": 2, "chain": "regtest", "bestblockhash": "cc" * 32},
        "getconnectioncount": 2,
        "getmempoolinfo": {"size": 1},
        "getchaintips": [
            {"height": 1, "hash": "f1" * 32, "branchlen": 1, "status": "valid-fork"},
            {"height": 2, "hash": "cc" * 32, "branchlen": 0, "status": "active"},
            {"height": 2, "hash": "f2" * 32, "branchlen": 2, "status": "valid-headers"},
        ],
        "getpeerinfo": [
            {
                "addr": "127.0.0.1:18602",
                "subver": "/Satoshi:29.0.0(gate-north)/",
                "synced_blocks": 2,
                "inbound": False,
                "pingtime": 0.0012,
            },
            {
                "addr": "127.0.0.1:50211",
                "subver": "/Satoshi:29.0.0/",
                "synced_blocks": 1,
                "inbound": True,
            },
        ],
    }

    def call(self, method, *params):
        if method == "getblockhash":
            return f"{params[0]:064x}"
        if method == "getblockheader":
            return {"hash": params[0], "time": 1_700_000_000, "nTx": 1}
        return self.ANSWERS[method]


def test_each_peer_is_named_by_its_role_and_carries_its_synced_height():
    body = status_of(BitcoindChain(_CannedNode(), "02" + "11" * 32)).get("/chain/status").json()
    assert not list(SCHEMA.iter_errors(body))
    assert body["peer_tips"] == [
        {
            "name": "127.0.0.1:50211",
            "address": "127.0.0.1:50211",
            "agent": "/Satoshi:29.0.0/",
            "height": 1,
            "inbound": True,
            "ping_ms": None,
        },
        {
            "name": "gate-north",
            "address": "127.0.0.1:18602",
            "agent": "/Satoshi:29.0.0(gate-north)/",
            "height": 2,
            "inbound": False,
            "ping_ms": 1,
        },
    ]


@pytest.mark.parametrize(
    ("subver", "name"),
    [
        ("/Satoshi:29.0.0(gate-north)/", "gate-north"),
        ("/Satoshi:29.0.0(campus; extra)/", "campus"),
        ("/Satoshi:29.0.0()/", "1.2.3.4:5"),
        ("/Satoshi:29.0.0/", "1.2.3.4:5"),
        ("", "1.2.3.4:5"),
    ],
)
def test_peer_name_reads_the_user_agent_comment(subver, name):
    assert peer_name(subver, "1.2.3.4:5") == name


def test_chain_tips_list_the_active_tip_first_then_forks_highest_first():
    body = status_of(BitcoindChain(_CannedNode(), "02" + "11" * 32)).get("/chain/status").json()
    assert not list(SCHEMA.iter_errors(body))
    assert body["chain_tips"] == [
        {"height": 2, "hash": "cc" * 32, "branch_length": 0, "status": "active"},
        {"height": 2, "hash": "f2" * 32, "branch_length": 2, "status": "valid-headers"},
        {"height": 1, "hash": "f1" * 32, "branch_length": 1, "status": "valid-fork"},
    ]


def test_the_mock_has_one_active_tip():
    body = status_of(MockChain(height=7)).get("/chain/status").json()
    assert body["chain_tips"] == [
        {"height": 7, "hash": body["tip"], "branch_length": 0, "status": "active"}
    ]


def test_the_mock_has_no_peers():
    assert status_of(MockChain()).get("/chain/status").json()["peer_tips"] == []


class _Wallet:
    def __init__(self, node, wallet=None):
        self.node, self.wallet = node, wallet

    def call(self, method, *params):
        return self.node.call(method, *params, wallet=self.wallet)


@pytest.mark.regtest
def test_a_real_node_reports_its_chain_tip_and_block_contents(regtest):
    chain = BitcoindChain(_Wallet(regtest), "02" + "11" * 32, node_name="club")
    miner = _Wallet(regtest, "miner")
    miner.call("sendtoaddress", miner.call("getnewaddress"), 0.01)
    regtest.call("generatetoaddress", 1, miner.call("getnewaddress"))
    body = status_of(chain).get("/chain/status").json()
    assert not list(SCHEMA.iter_errors(body))
    assert body["network"] == "regtest" and body["node"] == "club"
    assert body["height"] == regtest.call("getblockcount")
    assert body["tip"] == regtest.call("getbestblockhash")
    assert len(body["blocks"]) == 8
    assert body["blocks"][0]["tx_count"] == 2  # coinbase + the payment
    assert body["peers"] == 0 and body["mempool"] == 0
    assert body["peer_tips"] == []
    assert [tip["status"] for tip in body["chain_tips"]] == ["active"]
    assert body["chain_tips"][0]["hash"] == body["tip"]


@pytest.mark.regtest
def test_a_real_fork_shows_as_a_second_tip(regtest):
    """Invalidate the tip, mine a different block in its place: the node now
    knows two branches, and the one it left is listed as a fork."""
    chain = BitcoindChain(_Wallet(regtest), "02" + "11" * 32, node_name="club")
    miner = _Wallet(regtest, "miner")
    address = miner.call("getnewaddress")
    regtest.call("generatetoaddress", 1, address)
    left = regtest.call("getbestblockhash")
    regtest.call("invalidateblock", left)
    try:
        regtest.call("generatetoaddress", 2, miner.call("getnewaddress"))
        regtest.call("reconsiderblock", left)
        body = status_of(chain).get("/chain/status").json()
        assert not list(SCHEMA.iter_errors(body))
        tips = body["chain_tips"]
        assert tips[0]["status"] == "active" and tips[0]["hash"] == body["tip"]
        fork = next(tip for tip in tips if tip["hash"] == left)
        assert fork["status"] == "valid-fork" and fork["branch_length"] == 1
    finally:
        regtest.call("reconsiderblock", left)
