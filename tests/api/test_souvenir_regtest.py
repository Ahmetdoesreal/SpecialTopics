"""WALLET-14: the holder-only spend through the API and a real bitcoind (regtest)."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import BitcoindChain, ChainError
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from fastapi.testclient import TestClient
from souvenir_tx import HOLDER, souvenir_tx


class Node:
    def __init__(self, answers):
        self.answers = answers

    def call(self, method, *params):
        answer = self.answers[method]
        if isinstance(answer, BaseException):
            raise answer
        return answer


CLUB = "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c"


@pytest.mark.parametrize(
    ("reason", "code"),
    [
        ("non-final", "tx_refused"),
        ("mandatory-script-verify-flag-failed", "tx_refused"),
        ("missing-inputs", "output_spent"),
        ("txn-mempool-conflict", "output_spent"),
    ],
)
def test_broadcast_refusals_keep_the_nodes_reason(reason, code):
    node = Node({"testmempoolaccept": [{"allowed": False, "reject-reason": reason}]})
    with pytest.raises(ChainError, match=reason) as caught:
        BitcoindChain(node, CLUB).broadcast("00")
    assert caught.value.code == code


def test_broadcast_rpc_failure_is_a_chain_error():
    node = Node(
        {
            "testmempoolaccept": RpcError(
                "testmempoolaccept", {"code": -22, "message": "TX decode failed"}
            )
        }
    )
    with pytest.raises(ChainError) as caught:
        BitcoindChain(node, CLUB).broadcast("00")
    assert caught.value.code == "tx_refused"


@pytest.mark.regtest
def test_souvenir_spend_on_regtest(regtest, event_input):
    url = f"http://127.0.0.1:{regtest.rpc_port}"

    def wallet(name):
        return BitcoinRpc(url, user=regtest.user, password=regtest.password, wallet=name)

    miner = wallet("miner")
    regtest.call("createwallet", "souvenir-club")
    club = wallet("souvenir-club")
    club_pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    miner.call("sendtoaddress", club.call("getnewaddress"), 1)

    def mine(blocks=1, _seconds=None):
        miner.call("generatetoaddress", blocks, miner.call("getnewaddress"))

    mine()
    clock = [datetime(2027, 5, 1, tzinfo=UTC).timestamp()]
    real = BitcoindChain(club, club_pubkey, sleep=lambda s: mine(), poll_interval_s=0)
    api = TestClient(create_app(chain=real, clock=lambda: clock[0]), headers=ORGANIZER)
    event_input["capacity"] = 2
    event_id = api.post("/events", json=event_input).json()["id"]
    key = {"Idempotency-Key": "souvenir-1"}
    api.post(f"/events/{event_id}/mint", headers=key)  # 202: started
    assert api.post(f"/events/{event_id}/mint", headers=key).json()["status"] == "confirmed"
    tickets = api.get("/tickets", params={"event_id": event_id}).json()
    clock[0] = datetime(2027, 5, 15, tzinfo=UTC).timestamp()  # the event is over
    ticket = api.post(f"/tickets/{tickets[0]['id']}/assign", json={"holder_pubkey": HOLDER}).json()
    mine()

    public = TestClient(api.app)
    status = public.get(f"/tickets/{ticket['id']}/souvenir").json()
    assert status["open"] is False
    mine(status["blocks_left"] - 1)
    early = public.post(
        f"/tickets/{ticket['id']}/souvenir",
        json={"tx_hex": souvenir_tx(ticket["outpoint"], club_pubkey, ticket["lock_height"])},
    )
    assert (early.status_code, early.json()["code"]) == (409, "lock_not_open")

    mine()
    status = public.get(f"/tickets/{ticket['id']}/souvenir").json()
    assert (status["open"], status["tip_height"]) == (True, ticket["lock_height"])
    tx_hex = souvenir_tx(ticket["outpoint"], club_pubkey, ticket["lock_height"])
    response = public.post(f"/tickets/{ticket['id']}/souvenir", json={"tx_hex": tx_hex})
    assert response.status_code == 200, response.text
    txid = response.json()["released_txid"]
    assert txid in regtest.call("getrawmempool")
    move_txid, _, vout = ticket["outpoint"].partition(":")
    assert regtest.call("gettxout", move_txid, int(vout), True) is None  # spent in the mempool
    mine()
    spent = regtest.call("getrawtransaction", txid, True)
    assert spent["confirmations"] == 1
    assert spent["vout"][0]["value"] == pytest.approx(0.000008)
