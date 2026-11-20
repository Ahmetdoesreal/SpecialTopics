"""API-08: transfer PSBT intake, unusual-history flags, organizer approve/reject."""

from __future__ import annotations

import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import ChainError, MockChain
from campus_tickets_api.transfers.flags import BULK_BUYER_TICKETS, transfer_flags
from fastapi.testclient import TestClient
from openapi_schemas import errors
from test_contract_conformance import app_operations, contract_operations

REQUEST = "#/components/schemas/TransferRequest"
PROBLEM = "./schemas/error.schema.json"
ALICE, BOB, CAROL = "02" + "aa" * 32, "03" + "bb" * 32, "02" + "cc" * 32
START = datetime(2027, 5, 1, 10, tzinfo=UTC)
EVENT = {
    "name": "Bahar Şenliği 2027",
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "capacity": 8,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 20000,
}


class Clock:
    def __init__(self) -> None:
        self.now = START.timestamp()

    def __call__(self) -> float:
        return self.now

    def advance(self, **delta) -> None:
        self.now += timedelta(**delta).total_seconds()


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def api(chain, clock) -> TestClient:
    return TestClient(create_app(chain=chain, clock=clock))


@pytest.fixture
def event_id(api) -> str:
    event = api.post("/events", json=EVENT, headers=ORGANIZER).json()
    api.post(f"/events/{event['id']}/mint", headers=ORGANIZER)
    return event["id"]


def tickets(api, event_id) -> list[str]:
    return [t["id"] for t in api.get("/tickets", params={"event_id": event_id}).json()]


def assign(api, ticket_id, holder) -> None:
    response = api.post(
        f"/tickets/{ticket_id}/assign", json={"holder_pubkey": holder}, headers=ORGANIZER
    )
    assert response.status_code == 200, response.text


@pytest.fixture
def ticket_id(api, event_id, clock) -> str:
    """ALICE's ticket, assigned two hours ago (not a rapid resale)."""
    first = tickets(api, event_id)[0]
    assign(api, first, ALICE)
    clock.advance(hours=2)
    return first


def ask(api, ticket_id, to=BOB, price=15000):
    response = api.post(f"/tickets/{ticket_id}/transfers", json={"to_pubkey": to, "price": price})
    assert response.status_code == 201, response.text
    return response.json()


def submit(api, transfer, psbt=None):
    signed = psbt if psbt is not None else MockChain.sign_as_holder(transfer["psbt"], ALICE)
    return api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": signed})


# --- contract ---------------------------------------------------------------------------


def test_operations_are_in_the_contract():
    paths = (
        "/transfers",
        "/transfers/{transfer_id}",
        "/transfers/{transfer_id}/psbt",
        "/transfers/{transfer_id}/approve",
        "/transfers/{transfer_id}/reject",
    )
    ops = contract_operations(paths)
    assert ops == {
        ("GET", "/transfers"): "listTransferRequests",
        ("GET", "/transfers/{transfer_id}"): "getTransferRequest",
        ("POST", "/transfers/{transfer_id}/psbt"): "submitTransferPsbt",
        ("POST", "/transfers/{transfer_id}/approve"): "approveTransfer",
        ("POST", "/transfers/{transfer_id}/reject"): "rejectTransfer",
    }
    assert ops.items() <= app_operations().items()


# --- the plain path -------------------------------------------------------------------------


def test_the_request_carries_the_psbt_to_sign(api, chain, ticket_id):
    transfer = ask(api, ticket_id)
    assert errors(REQUEST, transfer) == []
    assert transfer["txid"] in chain.locked_psbts  # fee inputs held for this transfer
    fetched = api.get(f"/transfers/{transfer['id']}").json()
    assert fetched == transfer
    assert not any(key.startswith("_") for key in fetched)


def test_a_signed_psbt_completes_the_transfer(api, chain, ticket_id):
    before = api.get(f"/tickets/{ticket_id}").json()
    transfer = ask(api, ticket_id)
    response = submit(api, transfer)
    assert response.status_code == 200, response.text
    done = response.json()
    assert errors(REQUEST, done) == []
    assert done["status"] == "completed"
    assert done["txid"] == transfer["txid"]
    assert done["completed_at"] == "2027-05-01T12:00:00Z"

    ticket = api.get(f"/tickets/{ticket_id}").json()
    assert ticket["holder_pubkey"] == BOB
    assert ticket["outpoint"] == f"{transfer['txid']}:0"
    assert ticket["transfer_count"] == before["transfer_count"] + 1
    assert ticket["lock_height"] == before["lock_height"]
    assert before["outpoint"] in chain.spent
    assert chain.unspent[ticket["outpoint"]]["holder"] == BOB

    history = ticket["history"]
    assert [e["kind"] for e in history] == ["mint", "assignment", "transfer"]
    assert history[-1]["holder_pubkey"] == BOB
    assert history[-1]["price"] == 15000


def test_the_new_holder_can_transfer_again(api, ticket_id, clock):
    submit(api, ask(api, ticket_id))
    clock.advance(hours=2)
    second = ask(api, ticket_id, to=CAROL)
    assert second["transfer_number"] == 2
    signed = MockChain.sign_as_holder(second["psbt"], BOB)
    assert submit(api, second, signed).json()["status"] == "completed"


# --- refusals ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("make", "code"),
    [
        (lambda t: t["psbt"], "holder_signature_missing"),
        (lambda t: MockChain.sign_as_holder(t["psbt"], CAROL), "bad_holder_signature"),
        (lambda t: "bm90IGEgcHNidA==", "invalid_psbt"),
    ],
)
def test_a_wrong_psbt_is_refused(api, ticket_id, make, code):
    transfer = ask(api, ticket_id)
    response = submit(api, transfer, make(transfer))
    assert response.status_code == 422
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert body["code"] == "invalid_psbt"
    assert body["errors"][0]["code"] == code
    assert api.get(f"/transfers/{transfer['id']}").json()["status"] == "pending"
    assert api.get(f"/tickets/{ticket_id}").json()["holder_pubkey"] == ALICE


def test_the_psbt_of_another_transfer_is_refused(api, event_id, ticket_id):
    other = tickets(api, event_id)[1]
    assign(api, other, ALICE)
    theirs = ask(api, other, to=CAROL)
    mine = ask(api, ticket_id)
    response = submit(api, mine, MockChain.sign_as_holder(theirs["psbt"], ALICE))
    assert response.status_code == 422
    assert response.json()["errors"][0]["code"] == "not_this_move"


@pytest.mark.parametrize("body", [{}, {"psbt": ""}, {"psbt": 5}, {"psbt": "x", "extra": 1}, []])
def test_a_malformed_body_is_422(api, ticket_id, body):
    transfer = ask(api, ticket_id)
    response = api.post(f"/transfers/{transfer['id']}/psbt", json=body)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


def test_unknown_request_is_404(api):
    missing = "00000000-0000-4000-8000-000000000000"
    assert api.get(f"/transfers/{missing}").status_code == 404
    assert api.post(f"/transfers/{missing}/psbt", json={"psbt": "x"}).status_code == 404


def test_a_completed_request_cannot_be_submitted_again(api, ticket_id):
    transfer = ask(api, ticket_id)
    submit(api, transfer)
    again = submit(api, transfer)
    assert again.status_code == 409
    assert again.json()["code"] == "transfer_not_pending"


def test_a_ticket_that_moved_meanwhile_is_409(api, ticket_id):
    transfer = ask(api, ticket_id)
    api.app.state.tickets.update(ticket_id, outpoint="ab" * 32 + ":0")
    response = submit(api, transfer)
    assert response.status_code == 409
    assert response.json()["code"] == "ticket_changed"


def test_rules_are_checked_again(api, ticket_id):
    transfer = ask(api, ticket_id)
    api.app.state.tickets.update(ticket_id, status="used")
    response = submit(api, transfer)
    assert response.status_code == 422
    assert response.json()["code"] == "rule_violation"


def test_a_chain_failure_is_502_and_keeps_the_request(api, chain, ticket_id):
    transfer = ask(api, ticket_id)
    chain.fail_assign = True
    response = submit(api, transfer)
    assert response.status_code == 502
    assert api.get(f"/transfers/{transfer['id']}").json()["status"] == "pending"


def test_a_chain_failure_building_the_psbt_is_502(api, chain, ticket_id, monkeypatch):
    def broken(*args):
        raise ChainError("no funds", code="cannot_fund")

    monkeypatch.setattr(chain, "build_transfer", broken)
    response = api.post(f"/tickets/{ticket_id}/transfers", json={"to_pubkey": BOB, "price": 1})
    assert response.status_code == 502
    assert api.app.state.transfers.for_ticket(ticket_id) == []


def test_a_second_open_request_is_409(api, ticket_id):
    submit_flagged = ask(api, ticket_id)
    assert submit_flagged["status"] == "pending"
    response = api.post(f"/tickets/{ticket_id}/transfers", json={"to_pubkey": CAROL, "price": 1})
    assert response.status_code == 409


# --- flags and the organizer's decision ---------------------------------------------------------


def flagged(api, ticket_id, clock):
    """A transfer five minutes after the assignment: rapid resale."""
    clock.advance(hours=-2, minutes=5)
    transfer = ask(api, ticket_id)
    response = submit(api, transfer)
    assert response.status_code == 202, response.text
    return response.json()


def test_a_rapid_resale_is_held_for_an_organizer(api, chain, ticket_id, clock):
    held = flagged(api, ticket_id, clock)
    assert errors(REQUEST, held) == []
    assert held["status"] == "flagged"
    assert [f["code"] for f in held["flags"]] == ["rapid_resale"]
    assert "5 minutes" in held["flags"][0]["message"]
    assert api.get(f"/tickets/{ticket_id}").json()["holder_pubkey"] == ALICE
    assert held["txid"] in chain.locked_psbts  # not broadcast
    assert held["txid"] not in chain.transactions


def test_organizers_list_flagged_requests(api, ticket_id, clock):
    held = flagged(api, ticket_id, clock)
    assert api.get("/transfers", params={"status": "flagged"}).status_code == 401
    listed = api.get("/transfers", params={"status": "flagged"}, headers=ORGANIZER).json()
    assert [t["id"] for t in listed["items"]] == [held["id"]]
    assert api.get("/transfers", params={"status": "pending"}, headers=ORGANIZER).json() == {
        "items": []
    }
    bad = api.get("/transfers", params={"status": "lost"}, headers=ORGANIZER)
    assert bad.status_code == 422


def test_approving_broadcasts_the_held_psbt(api, chain, ticket_id, clock):
    held = flagged(api, ticket_id, clock)
    assert api.post(f"/transfers/{held['id']}/approve").status_code == 401
    clock.advance(minutes=30)
    response = api.post(f"/transfers/{held['id']}/approve", headers=ORGANIZER)
    assert response.status_code == 200, response.text
    done = response.json()
    assert errors(REQUEST, done) == []
    assert done["status"] == "completed"
    assert done["decided_at"] == done["completed_at"] == "2027-05-01T10:35:00Z"
    assert done["flags"][0]["code"] == "rapid_resale"  # kept for the record
    assert api.get(f"/tickets/{ticket_id}").json()["holder_pubkey"] == BOB
    assert done["txid"] in chain.transactions
    again = api.post(f"/transfers/{held['id']}/approve", headers=ORGANIZER)
    assert again.status_code == 409 and again.json()["code"] == "transfer_not_flagged"


def test_rejecting_keeps_the_ticket_and_unlocks_the_fee_inputs(api, chain, ticket_id, clock):
    held = flagged(api, ticket_id, clock)
    response = api.post(f"/transfers/{held['id']}/reject", headers=ORGANIZER)
    assert response.status_code == 200
    assert response.json()["status"] == "rejected"
    assert held["txid"] not in chain.locked_psbts
    assert api.get(f"/tickets/{ticket_id}").json()["holder_pubkey"] == ALICE
    assert api.post(f"/transfers/{held['id']}/reject", headers=ORGANIZER).status_code == 409
    # the ticket is free for a new request
    assert ask(api, ticket_id, to=CAROL)["status"] == "pending"


def test_a_pending_request_cannot_be_decided(api, ticket_id):
    transfer = ask(api, ticket_id)
    for action in ("approve", "reject"):
        response = api.post(f"/transfers/{transfer['id']}/{action}", headers=ORGANIZER)
        assert response.status_code == 409


def test_approve_with_a_chain_failure_stays_flagged(api, chain, ticket_id, clock):
    held = flagged(api, ticket_id, clock)
    chain.fail_assign = True
    response = api.post(f"/transfers/{held['id']}/approve", headers=ORGANIZER)
    assert response.status_code == 502
    assert api.get(f"/transfers/{held['id']}").json()["status"] == "flagged"


def test_a_bulk_buyer_is_flagged(api, event_id, clock):
    ids = tickets(api, event_id)
    for other in ids[1 : 1 + BULK_BUYER_TICKETS]:
        assign(api, other, BOB)
    assign(api, ids[0], ALICE)
    clock.advance(hours=2)
    response = submit(api, ask(api, ids[0]))
    assert response.status_code == 202
    assert [f["code"] for f in response.json()["flags"]] == ["bulk_buyer"]


# --- flags, unit --------------------------------------------------------------------------------


def entry(kind, holder, at):
    return SimpleNamespace(kind=kind, holder_pubkey=holder, at=at)


NOW = START + timedelta(days=1)


def codes(**kwargs):
    base = {
        "ticket": {"id": "t", "holder_pubkey": BOB},
        "to_pubkey": CAROL,
        "history": [entry("mint", None, None), entry("assignment", BOB, NOW - timedelta(days=1))],
        "event_tickets": [],
        "now": NOW,
    }
    return [f.code for f in transfer_flags(**{**base, **kwargs})]


def test_flags_quiet_history():
    assert codes() == []


def test_flags_rapid_resale_uses_the_last_move():
    history = [
        entry("mint", None, None),
        entry("assignment", ALICE, NOW - timedelta(days=2)),
        entry("transfer", BOB, NOW - timedelta(minutes=59)),
    ]
    assert codes(history=history) == ["rapid_resale"]
    history[-1] = entry("transfer", BOB, NOW - timedelta(minutes=60))
    assert codes(history=history) == []


def test_flags_bounce_back():
    history = [
        entry("mint", None, None),
        entry("assignment", CAROL, NOW - timedelta(days=2)),
        entry("transfer", BOB, NOW - timedelta(days=1)),
    ]
    assert codes(history=history) == ["bounce_back"]


def test_flags_bulk_buyer_ignores_void_and_this_ticket():
    held = [{"id": f"x{i}", "holder_pubkey": CAROL, "status": "assigned"} for i in range(3)]
    assert codes(event_tickets=held) == []
    void = {"id": "v", "holder_pubkey": CAROL, "status": "void"}
    assert codes(event_tickets=[*held, void]) == []
    assert codes(event_tickets=[*held, {**held[0], "id": "x3"}]) == ["bulk_buyer"]


# --- regtest end to end ---------------------------------------------------------------------


@pytest.mark.regtest
def test_transfer_on_regtest(regtest, event_input):
    from campus_tickets_api.chain import BitcoindChain
    from campus_tickets_chain.psbt import Psbt
    from campus_tickets_chain.rpc import BitcoinRpc
    from campus_tickets_chain.sighash import ticket_sighash
    from campus_tickets_chain.ticket_script import TicketScript
    from campus_tickets_chain.witness import add_partial_signature

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "chain"))
    from spending import new_key, pub, sign

    url = f"http://127.0.0.1:{regtest.rpc_port}"

    def wallet(name):
        return BitcoinRpc(url, user=regtest.user, password=regtest.password, wallet=name)

    miner = wallet("miner")
    regtest.call("createwallet", "api-transfer-club")
    club = wallet("api-transfer-club")
    club_pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]
    miner.call("sendtoaddress", club.call("getnewaddress"), 1)

    def mine_a_block(_seconds=0):
        miner.call("generatetoaddress", 1, miner.call("getnewaddress"))

    mine_a_block()
    clock = Clock()
    real = BitcoindChain(club, club_pubkey, sleep=mine_a_block, poll_interval_s=0)
    api = TestClient(create_app(chain=real, clock=clock))
    event_input["capacity"] = 2
    event_id = api.post("/events", json=event_input, headers=ORGANIZER).json()["id"]
    minted = api.post(f"/events/{event_id}/mint", headers={**ORGANIZER, "Idempotency-Key": "t1"})
    assert minted.status_code == 202
    api.post(f"/events/{event_id}/mint", headers={**ORGANIZER, "Idempotency-Key": "t1"})
    ticket_id = tickets(api, event_id)[0]

    alice, bob = new_key(), new_key()
    assign(api, ticket_id, pub(alice).hex())
    mine_a_block()
    clock.advance(hours=2)
    transfer = ask(api, ticket_id, to=pub(bob).hex(), price=10000)

    ticket = api.get(f"/tickets/{ticket_id}").json()
    script = TicketScript.from_hex(pub(alice).hex(), club_pubkey, ticket["lock_height"])
    psbt = Psbt.from_base64(transfer["psbt"])
    index = psbt.input_index(ticket["outpoint"])
    digest = ticket_sighash(psbt.tx, index, script, 1000)
    add_partial_signature(psbt, index, script.holder_pubkey, sign(alice, digest))

    unsigned = submit(api, transfer, transfer["psbt"])
    assert unsigned.json()["errors"][0]["code"] == "holder_signature_missing"
    response = submit(api, transfer, psbt.to_base64())
    assert response.status_code == 200, response.text
    assert response.json()["txid"] == transfer["txid"]
    assert transfer["txid"] in regtest.call("getrawmempool")
    mine_a_block()
    moved = api.get(f"/tickets/{ticket_id}").json()
    assert moved["holder_pubkey"] == pub(bob).hex()
    out = regtest.call("gettxout", transfer["txid"], 0, True)
    expected = TicketScript.from_hex(pub(bob).hex(), club_pubkey, ticket["lock_height"])
    assert out["scriptPubKey"]["hex"] == expected.script_pubkey.hex()
