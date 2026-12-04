"""API-15: GET /chain/status, the API's node as the panel's network bar shows it."""

from __future__ import annotations

import pytest
from campus_tickets_api.app import create_app
from campus_tickets_api.chain import BitcoindChain, ChainError, MockChain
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
