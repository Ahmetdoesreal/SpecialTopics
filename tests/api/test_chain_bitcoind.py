"""API-05: BitcoindChain, the real ChainClient, with a scripted node and on regtest."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import BitcoindChain, ChainError, MockChain, chain_from_env
from campus_tickets_chain import TicketScript
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_chain.tx import p2wpkh_script
from fastapi.testclient import TestClient

# Valid secp256k1 points (BIP84 test vectors, TEST ONLY).
CLUB = "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c"
HOLDER = "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319"
NEW_HOLDER = "03" + "22" * 32  # also on the curve


class Node:
    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def call(self, method, *params):
        self.calls.append(method)
        answer = self.answers[method]
        if isinstance(answer, list):
            answer = answer.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        return answer


def chain(node, **kwargs):
    clock = iter(range(0, 10_000, 5))
    return BitcoindChain(node, CLUB, sleep=lambda s: None, monotonic=lambda: next(clock), **kwargs)


# --- environment ---------------------------------------------------------------------------


def test_without_a_node_url_the_mock_is_used():
    assert isinstance(chain_from_env({}), MockChain)


def test_a_node_url_needs_the_club_key():
    with pytest.raises(ValueError, match="CLUB_PUBKEY"):
        chain_from_env({"BITCOIND_RPC_URL": "http://127.0.0.1:1"})


def test_chain_from_env_builds_the_wallet_client():
    built = chain_from_env(
        {
            "BITCOIND_RPC_URL": "http://127.0.0.1:18443",
            "BITCOIND_RPC_USER": "u",
            "BITCOIND_RPC_PASSWORD": "p",
            "CLUB_WALLET": "club-1",
            "CLUB_PUBKEY": CLUB.upper(),
            "CHAIN_FEE_RATE_SAT_VB": "3",
            "CHAIN_MIN_CONFIRMATIONS": "2",
        }
    )
    assert isinstance(built, BitcoindChain)
    assert built.club_pubkey == CLUB
    assert (built.fee_rate_sat_vb, built.min_confirmations) == (Decimal(3), 2)
    assert built.wallet.url.endswith("/wallet/club-1")


# --- scripted node ---------------------------------------------------------------------------


def test_wait_confirmed_polls_until_confirmed():
    node = Node(
        {"gettransaction": [{"confirmations": 0}, {"confirmations": 0}, {"confirmations": 1}]}
    )
    chain(node).wait_confirmed("ab" * 32)
    assert node.calls == ["gettransaction"] * 3


def test_wait_confirmed_times_out_resumably():
    node = Node({"gettransaction": {"confirmations": 0}})
    with pytest.raises(ChainError) as caught:
        chain(node, confirm_timeout_s=20).wait_confirmed("ab" * 32)
    assert caught.value.code == "timeout"


def test_an_unreachable_node_is_resumable():
    node = Node({"gettransaction": ConnectionRefusedError("refused")})
    with pytest.raises(ChainError) as caught:
        chain(node).wait_confirmed("ab" * 32)
    assert caught.value.code == "unavailable"


def test_a_conflicted_mint_is_not_resumable():
    node = Node({"gettransaction": {"confirmations": -1}})
    with pytest.raises(ChainError) as caught:
        chain(node).wait_confirmed("ab" * 32)
    assert caught.value.code is None


def test_rpc_errors_become_chain_errors():
    node = Node(
        {"getblockcount": RpcError("getblockcount", {"code": -28, "message": "warming up"})}
    )
    with pytest.raises(ChainError, match="warming up"):
        chain(node).tip_height()


def test_reissue_refusals_keep_their_code():
    node = Node({"gettxout": None})
    with pytest.raises(ChainError) as caught:
        chain(node).reissue("ab" * 32 + ":0", HOLDER, 1288)
    assert caught.value.code == "output_spent"


def test_reissue_checks_the_holders_script():
    script = TicketScript.from_hex(HOLDER, CLUB, 1288).script_pubkey.hex()
    node = Node({"gettxout": {"value": Decimal("0.00001"), "scriptPubKey": {"hex": "00" * 34}}})
    with pytest.raises(ChainError) as caught:
        chain(node).reissue("ab" * 32 + ":0", HOLDER, 1288)
    assert caught.value.code == "script_mismatch"
    assert script != "00" * 34


# --- regtest: the API on a real node --------------------------------------------------------


@pytest.mark.regtest
def test_mint_assign_and_reissue_on_regtest(regtest, event_input):
    url = f"http://127.0.0.1:{regtest.rpc_port}"

    def wallet(name):
        return BitcoinRpc(url, user=regtest.user, password=regtest.password, wallet=name)

    miner = wallet("miner")
    regtest.call("createwallet", "api-club")
    club = wallet("api-club")
    club_pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    miner.call("sendtoaddress", club.call("getnewaddress"), 1)
    miner.call("generatetoaddress", 1, miner.call("getnewaddress"))

    def mine_a_block(_seconds):
        miner.call("generatetoaddress", 1, miner.call("getnewaddress"))

    real = BitcoindChain(club, club_pubkey, sleep=mine_a_block, poll_interval_s=0)
    now = datetime(2027, 5, 1, tzinfo=UTC).timestamp()
    api = TestClient(create_app(chain=real, clock=lambda: now), headers=ORGANIZER)
    event_input["capacity"] = 5
    event_id = api.post("/events", json=event_input).json()["id"]

    job = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "regtest-1"})
    assert job.status_code == 202
    finished = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "regtest-1"})
    assert finished.json()["status"] == "confirmed"
    txid = finished.json()["txid"]
    assert regtest.call("getrawtransaction", txid, True)["confirmations"] >= 1
    tickets = api.get("/tickets", params={"event_id": event_id}).json()
    assert [t["id"] for t in tickets] == [f"{txid}:{vout}" for vout in range(5)]
    club_script = p2wpkh_script(bytes.fromhex(club_pubkey)).hex()
    assert regtest.call("gettxout", txid, 4)["scriptPubKey"]["hex"] == club_script

    assigned = api.post(f"/tickets/{txid}:0/assign", json={"holder_pubkey": HOLDER}).json()
    move_txid, _ = assigned["outpoint"].split(":")
    assert move_txid in regtest.call("getrawmempool")
    expected = TicketScript.from_hex(HOLDER, club_pubkey, assigned["lock_height"])
    out = regtest.call("gettxout", move_txid, 0, True)
    assert out["scriptPubKey"]["hex"] == expected.script_pubkey.hex()
    mine_a_block(0)

    body = api.post(f"/tickets/{txid}:0/reissue").json()
    assert body["voided_outpoint"] == assigned["outpoint"]
    replacement = regtest.call("gettxout", body["replacement_txid"], body["replacement_vout"], True)
    assert replacement["scriptPubKey"]["hex"] == club_script
    assert replacement["value"] == pytest.approx(0.00001)
    mine_a_block(0)

    again = api.post(
        f"/tickets/{body['replacement']['id']}/assign", json={"holder_pubkey": NEW_HOLDER}
    )
    assert again.status_code == 200
    history = api.get(f"/tickets/{body['replacement']['id']}").json()["history"]
    assert [e["kind"] for e in history] == ["mint", "assignment"]
