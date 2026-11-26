"""API-06: requests that fail halfway are finished, never done twice.

* An assignment whose broadcast got no answer is kept; repeating the request
  sends the same transaction again (mock chain, scripted node, and regtest).
* A chain move whose history write found the store down still succeeds; the
  history is written once the store is back.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import BitcoindChain, ChainError, MockChain, PendingMove
from campus_tickets_api.recovery import HistoryBacklog
from campus_tickets_api.retry import RetryPolicy
from campus_tickets_api.storage import StoreUnavailableError
from campus_tickets_chain.psbt import Tx
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_data.provenance import ProvenanceError
from fastapi.testclient import TestClient
from openapi_schemas import errors

PROBLEM = "./schemas/error.schema.json"
BUYER = "02" + "ab" * 32
OTHER = "03" + "cd" * 32
NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def api(chain) -> TestClient:
    return TestClient(create_app(chain=chain, clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def tickets(api, event_input) -> list[str]:
    event_input["capacity"] = 3
    event_id = api.post("/events", json=event_input).json()["id"]
    assert api.post(f"/events/{event_id}/mint").status_code == 202
    return [t["id"] for t in api.get("/tickets", params={"event_id": event_id}).json()]


def assign(api, ticket_id, holder=BUYER):
    return api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": holder})


def assert_unknown(response):
    assert response.status_code == 503, response.text
    body = response.json()
    assert body["code"] == "chain_outcome_unknown"
    assert errors(PROBLEM, body) == []
    assert int(response.headers["retry-after"]) > 0


# --- An assignment whose broadcast got no answer -------------------------------------------------


@pytest.mark.parametrize("landed", [False, True])
def test_a_lost_answer_is_finished_by_repeating_the_request(api, chain, tickets, landed):
    chain.unknown_broadcasts, chain.lost_sends_land = 1, landed
    assert_unknown(assign(api, tickets[0]))
    assert api.get(f"/tickets/{tickets[0]}").json()["status"] == "unassigned"
    assert len(api.app.state.pending_assignments) == 1

    finished = assign(api, tickets[0])
    assert finished.status_code == 200, finished.text
    move_txid = finished.json()["outpoint"].split(":")[0]
    assert chain.transactions.count(move_txid) == 1  # one move, sent or resent
    assert finished.json()["status"] == "assigned"
    assert len(api.app.state.pending_assignments) == 0
    history = api.get(f"/tickets/{tickets[0]}").json()["history"]
    assert [entry["kind"] for entry in history] == ["mint", "assignment"]


def test_a_node_that_stays_silent_keeps_the_move_pending(api, chain, tickets):
    chain.unknown_broadcasts = 3
    for _ in range(3):
        assert_unknown(assign(api, tickets[0]))
    assert len(api.app.state.pending_assignments) == 1
    finished = assign(api, tickets[0])
    assert finished.status_code == 200
    assert finished.json()["lock_height"] == assign_lock_height(api, tickets[0])


def assign_lock_height(api, ticket_id):
    return api.get(f"/tickets/{ticket_id}").json()["lock_height"]


def test_the_resent_move_keeps_its_first_lock_height(api, chain, tickets):
    chain.unknown_broadcasts = 1
    assert_unknown(assign(api, tickets[0]))
    pending = api.app.state.pending_assignments.get(tickets[0])
    chain.height += 500  # blocks went by before the retry
    finished = assign(api, tickets[0]).json()
    assert finished["lock_height"] == pending.lock_height
    assert finished["outpoint"] == pending.move.outpoint


def test_another_key_cannot_take_a_ticket_with_a_pending_move(api, chain, tickets):
    chain.unknown_broadcasts, chain.lost_sends_land = 1, True
    assert_unknown(assign(api, tickets[0]))
    refused = assign(api, tickets[0], holder=OTHER)
    assert refused.status_code == 409
    assert refused.json()["code"] == "assignment_pending"
    assert errors(PROBLEM, refused.json()) == []
    assert assign(api, tickets[0]).json()["holder_pubkey"] == BUYER


def test_a_pending_move_the_node_refuses_is_replaced_by_a_fresh_one(api, chain, tickets):
    chain.unknown_broadcasts = 1
    assert_unknown(assign(api, tickets[0]))

    def refuse(_pending):
        raise ChainError("an input is spent elsewhere", code="move_refused")

    chain.resume_move = refuse
    finished = assign(api, tickets[0])
    assert finished.status_code == 200
    assert len(api.app.state.pending_assignments) == 0


def test_other_tickets_are_not_held_up_by_a_pending_move(api, chain, tickets):
    chain.unknown_broadcasts = 1
    assert_unknown(assign(api, tickets[0]))
    assert assign(api, tickets[1], holder=OTHER).status_code == 200
    assert assign(api, tickets[0]).status_code == 200


def test_a_plain_chain_failure_keeps_nothing_pending(api, chain, tickets):
    chain.fail_assign = True
    failed = assign(api, tickets[0])
    assert failed.status_code == 502
    assert failed.json()["code"] == "chain_error"
    assert len(api.app.state.pending_assignments) == 0


# --- History writes that wait for the store ------------------------------------------------------


class FlakyHistory:
    """The real ProvenanceLog, except that ``record_move`` fails while ``down``."""

    def __init__(self, real) -> None:
        self.real = real
        self.down = False
        self.attempts = 0

    def record_move(self, *args, **kwargs):
        self.attempts += 1
        if self.down:
            raise StoreUnavailableError("Oxigraph is unreachable", sent=False)
        return self.real.record_move(*args, **kwargs)


def test_a_move_is_not_failed_when_only_its_history_write_fails(api, tickets):
    backlog = api.app.state.history_backlog
    flaky = backlog.provenance = FlakyHistory(backlog.provenance)
    flaky.down = True
    response = assign(api, tickets[0])
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "assigned"
    assert len(backlog) == 1

    flaky.down = False
    assert assign(api, tickets[1], holder=OTHER).status_code == 200
    assert len(backlog) == 0
    for ticket_id in tickets[:2]:
        history = api.get(f"/tickets/{ticket_id}").json()["history"]
        assert [entry["kind"] for entry in history] == ["mint", "assignment"], ticket_id


def test_a_waiting_transfer_history_is_written_in_order(api, tickets):
    backlog = api.app.state.history_backlog
    flaky = backlog.provenance = FlakyHistory(backlog.provenance)
    flaky.down = True
    assign(api, tickets[0])
    assign(api, tickets[1])
    assert len(backlog) == 2
    flaky.down = False
    assert backlog.flush() == 0
    assert len(backlog) == 0


def test_the_backlog_drops_a_move_the_history_cannot_take():
    class Refusing:
        def record_move(self, *_args, **_kwargs):
            raise ProvenanceError("unknown output")

    backlog = HistoryBacklog(Refusing())
    backlog.record_move("assignment", "ab" * 32, mint_outpoint="x")
    assert len(backlog) == 0


def test_the_backlog_replays_a_write_that_did_land_without_doubling_it(api, tickets):
    """The store applied the write but the answer was lost: replaying is harmless."""
    backlog = api.app.state.history_backlog
    real = backlog.provenance

    class AppliedButLost:
        calls = 0

        def record_move(self, *args, **kwargs):
            self.calls += 1
            real.record_move(*args, **kwargs)
            if self.calls == 1:
                raise StoreUnavailableError("timed out")
            return real.record_move(*args, **kwargs)

    backlog.provenance = AppliedButLost()
    assert assign(api, tickets[0]).status_code == 200
    assert len(backlog) == 1
    assert backlog.flush() == 0
    history = api.get(f"/tickets/{tickets[0]}").json()["history"]
    assert [entry["kind"] for entry in history] == ["mint", "assignment"]


# --- BitcoindChain with a scripted node ----------------------------------------------------------

CLUB = "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c"
RAW = "02000000" + "01" + "ab" * 32 + "00000000" + "00" + "ffffffff" + "01"
RAW += "e803000000000000" + "00" + "00000000"
TXID = Tx.parse(bytes.fromhex(RAW)).txid
PENDING = PendingMove(TXID, RAW, f"{TXID}:0")


class Node:
    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def call(self, method, *params):
        self.calls.append((method, params))
        answer = self.answers[method]
        if isinstance(answer, list):
            answer = answer.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        return answer


def scripted(node, attempts=3):
    retry = RetryPolicy(attempts=attempts, sleep=lambda s: None, jitter=lambda: 0.0)
    return BitcoindChain(node, CLUB, retry=retry, sleep=lambda s: None)


def test_reads_are_repeated_while_the_node_is_unreachable():
    node = Node({"getblockcount": [ConnectionRefusedError(), TimeoutError(), 812]})
    assert scripted(node).tip_height() == 812
    assert len(node.calls) == 3


def test_a_read_that_keeps_failing_is_unavailable():
    node = Node({"gettransaction": [ConnectionRefusedError()] * 3})
    with pytest.raises(ChainError) as raised:
        scripted(node).confirmations("ab" * 32)
    assert raised.value.code == "unavailable"


def test_a_node_error_is_not_repeated():
    node = Node({"getblockcount": [RpcError("getblockcount", {"code": -28, "message": "x"}), 1]})
    with pytest.raises(ChainError):
        scripted(node).tip_height()
    assert len(node.calls) == 1


def test_resending_a_move_already_in_a_block_counts_as_sent():
    error = RpcError("sendrawtransaction", {"code": -27, "message": "already in utxo set"})
    node = Node({"sendrawtransaction": error})
    assert scripted(node).resume_move(PENDING) == PENDING.outpoint


def test_resending_survives_a_timeout_in_between():
    node = Node({"sendrawtransaction": [TimeoutError(), TXID]})
    assert scripted(node).resume_move(PENDING) == PENDING.outpoint


def test_a_node_that_stays_silent_keeps_the_move():
    node = Node({"sendrawtransaction": [TimeoutError()] * 3})
    with pytest.raises(ChainError) as raised:
        scripted(node).resume_move(PENDING)
    assert raised.value.code == "broadcast_unknown"
    assert raised.value.pending == PENDING


def test_a_refused_resend_unlocks_its_inputs():
    error = RpcError(
        "sendrawtransaction", {"code": -25, "message": "bad-txns-inputs-missingorspent"}
    )
    node = Node(
        {
            "sendrawtransaction": error,
            "listlockunspent": [[{"txid": "ab" * 32, "vout": 0}]],
            "lockunspent": True,
        }
    )
    with pytest.raises(ChainError) as raised:
        scripted(node).resume_move(PENDING)
    assert raised.value.code == "move_refused"
    assert ("lockunspent", (True, [{"txid": "ab" * 32, "vout": 0}])) in node.calls


def test_chain_from_env_sets_the_attempts():
    from campus_tickets_api.chain import chain_from_env

    built = chain_from_env(
        {
            "BITCOIND_RPC_URL": "http://127.0.0.1:1",
            "BITCOIND_RPC_USER": "u",
            "BITCOIND_RPC_PASSWORD": "p",
            "CLUB_PUBKEY": CLUB,
            "BITCOIND_ATTEMPTS": "5",
        }
    )
    assert built.retry.attempts == 5


# --- regtest: a lost answer on a real node -------------------------------------------------------


class LosesAnswers:
    """A wallet client whose ``sendrawtransaction`` answers go missing.

    ``deliver``: the node gets the transaction and only the answer is lost;
    otherwise the call never reaches the node.
    """

    def __init__(self, wallet: BitcoinRpc, losses: int, *, deliver: bool) -> None:
        self.wallet = wallet
        self.losses = losses
        self.deliver = deliver
        self.sends = 0

    def call(self, method, *params):
        if method == "sendrawtransaction" and self.losses > 0:
            self.losses -= 1
            if self.deliver:
                self.sends += 1
                self.wallet.call(method, *params)
                raise TimeoutError("timed out")
            raise ConnectionRefusedError("refused")
        if method == "sendrawtransaction":
            self.sends += 1
        return self.wallet.call(method, *params)


@pytest.mark.regtest
@pytest.mark.parametrize("deliver", [True, False])
def test_a_lost_answer_on_regtest_ends_in_one_move(regtest, event_input, deliver):
    url = f"http://127.0.0.1:{regtest.rpc_port}"

    def wallet(name):
        return BitcoinRpc(url, user=regtest.user, password=regtest.password, wallet=name)

    name = f"api-club-lost-{deliver}"
    miner = wallet("miner")
    regtest.call("createwallet", name)
    club = wallet(name)
    club_pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    miner.call("sendtoaddress", club.call("getnewaddress"), 1)
    miner.call("generatetoaddress", 1, miner.call("getnewaddress"))

    def mine_a_block(_seconds=0):
        miner.call("generatetoaddress", 1, miner.call("getnewaddress"))

    flaky = LosesAnswers(club, 0, deliver=deliver)
    retry = RetryPolicy(attempts=3, sleep=lambda s: None)
    real = BitcoindChain(flaky, club_pubkey, sleep=mine_a_block, poll_interval_s=0, retry=retry)
    api = TestClient(create_app(chain=real, clock=lambda: NOW), headers=ORGANIZER)
    event_input["capacity"] = 2
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "lost-1"})
    txid = api.post(f"/events/{event_id}/mint", headers={"Idempotency-Key": "lost-1"}).json()[
        "txid"
    ]
    ticket_id = f"{txid}:0"

    flaky.losses = 3  # three attempts per request: the first assignment loses all of them
    assert_unknown(assign(api, ticket_id))
    pending = api.app.state.pending_assignments.get(ticket_id)
    in_mempool = pending.move.txid in regtest.call("getrawmempool")
    assert in_mempool is deliver
    # A move that never left keeps its fee inputs locked: nothing else may spend them
    # meanwhile. (A delivered one spends them in the mempool, which also unlocks them.)
    locked = {(c["txid"], c["vout"]) for c in club.call("listlockunspent")}
    spent = {
        (i.prevout.txid, i.prevout.vout) for i in Tx.parse(bytes.fromhex(pending.move.raw)).inputs
    }
    if not deliver:
        assert spent - {(txid, 0)} <= locked

    finished = assign(api, ticket_id)
    assert finished.status_code == 200, finished.text
    assert finished.json()["outpoint"] == pending.move.outpoint
    assert pending.move.txid in regtest.call("getrawmempool")
    mine_a_block()
    assert regtest.call("gettxout", pending.move.txid, 0)["confirmations"] == 1
    assert regtest.call("gettxout", txid, 0) is None
    # Sent again once confirmed: "already in the chain" counts as sent.
    assert real.resume_move(pending.move) == pending.move.outpoint
