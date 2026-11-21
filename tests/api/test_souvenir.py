"""WALLET-14: the holder's own spend of a ticket after its CLTV lock, via the API."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.chain.mock import MOCK_CLUB_PUBKEY
from campus_tickets_chain.psbt import Tx
from campus_tickets_chain.ticket_script import TicketScript
from coincurve import PrivateKey
from fastapi.testclient import TestClient
from openapi_schemas import errors
from souvenir_tx import HOLDER, SEQUENCE_FINAL, souvenir_tx

NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()
STATUS = "#/components/schemas/SouvenirStatus"
TICKET = "#/components/schemas/Ticket"
PROBLEM = "./schemas/error.schema.json"


@pytest.fixture
def chain() -> MockChain:
    return MockChain()


@pytest.fixture
def api(chain) -> TestClient:
    return TestClient(create_app(chain=chain, clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def tickets(api, event_input) -> list[dict]:
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint")
    return api.get("/tickets", params={"event_id": event_id}).json()


@pytest.fixture
def ticket(api, tickets) -> dict:
    return api.post(f"/tickets/{tickets[0]['id']}/assign", json={"holder_pubkey": HOLDER}).json()


@pytest.fixture
def public(api) -> TestClient:
    return TestClient(api.app)  # no token: the holder's signature is the authorization


def spend(ticket, **kwargs):
    return souvenir_tx(ticket["outpoint"], MOCK_CLUB_PUBKEY, ticket["lock_height"], **kwargs)


def release(public, ticket, tx_hex):
    return public.post(f"/tickets/{ticket['id']}/souvenir", json={"tx_hex": tx_hex})


def test_status_before_the_lock(public, chain, ticket):
    response = public.get(f"/tickets/{ticket['id']}/souvenir")
    assert response.status_code == 200
    body = response.json()
    assert errors(STATUS, body) == []
    script = TicketScript.from_hex(HOLDER, MOCK_CLUB_PUBKEY, ticket["lock_height"])
    assert body == {
        "ticket_id": ticket["id"],
        "outpoint": ticket["outpoint"],
        "holder_pubkey": HOLDER,
        "lock_height": ticket["lock_height"],
        "tip_height": chain.height,
        "blocks_left": ticket["lock_height"] - chain.height,
        "open": False,
        "witness_script_hex": script.witness_script.hex(),
        "value_sat": 1000,
        "released_txid": None,
    }


def test_release_after_the_lock(public, api, chain, ticket):
    chain.height = ticket["lock_height"]
    assert public.get(f"/tickets/{ticket['id']}/souvenir").json()["open"] is True
    tx_hex = spend(ticket)
    response = release(public, ticket, tx_hex)
    assert response.status_code == 200, response.text
    body = response.json()
    assert errors(TICKET, body) == []
    assert body["released_txid"] == Tx.parse(bytes.fromhex(tx_hex)).txid
    assert body["released_at"] == "2027-05-01T00:00:00Z"
    assert ticket["outpoint"] in chain.spent
    assert api.get(f"/tickets/{ticket['id']}").json()["released_txid"] == body["released_txid"]
    status = public.get(f"/tickets/{ticket['id']}/souvenir").json()
    assert status["released_txid"] == body["released_txid"]

    again = release(public, ticket, tx_hex)
    assert again.status_code == 409
    assert again.json()["code"] == "already_released"


def test_a_used_ticket_can_be_kept_as_a_souvenir(public, api, chain, ticket):
    api.app.state.tickets.update(ticket["id"], status="used", checked_in_at="2027-04-30T19:00:00Z")
    chain.height = ticket["lock_height"] + 10
    assert release(public, ticket, spend(ticket, locktime=chain.height)).status_code == 200


def test_a_released_ticket_cannot_be_transferred(public, chain, ticket):
    chain.height = ticket["lock_height"]
    release(public, ticket, spend(ticket))
    response = public.post(
        f"/tickets/{ticket['id']}/transfers",
        json={"to_pubkey": "03" + "cd" * 32, "price": 0},
    )
    assert response.status_code == 422
    assert response.json()["errors"][0]["code"] == "ticket_released"


def test_before_the_lock_is_refused(public, chain, ticket):
    chain.height = ticket["lock_height"] - 3
    response = release(public, ticket, spend(ticket, locktime=chain.height))
    assert response.status_code == 409
    assert response.json()["code"] == "lock_not_open"
    assert "3 blocks" in response.json()["detail"]
    assert ticket["outpoint"] not in chain.spent


@pytest.mark.parametrize(
    ("kwargs", "code"),
    [
        ({"locktime": 5}, "bad_locktime"),
        ({"locktime": 10**7}, "bad_locktime"),  # above the tip: not final yet
        ({"sequence": SEQUENCE_FINAL}, "bad_locktime"),
        ({"value": 1001}, "no_output"),
        ({"sighash": 0x81}, "bad_signature"),
        ({"key": PrivateKey(b"\x07" * 32)}, "bad_signature"),
        ({"branch": b"\x01"}, "not_holder_only"),
        ({"holder": PrivateKey(b"\x09" * 32).public_key.format().hex()}, "not_holder_only"),
        ({"extra_input": "ee" * 32 + ":1"}, "not_this_ticket"),
    ],
)
def test_wrong_spends_are_explained(public, chain, ticket, kwargs, code):
    chain.height = ticket["lock_height"] + 1
    response = release(public, ticket, spend(ticket, **kwargs))
    assert response.status_code == 422, response.text
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert (body["code"], body["errors"][0]["code"]) == ("invalid_tx", code)
    assert ticket["outpoint"] not in chain.spent


def test_another_tickets_spend_is_refused(public, api, chain, tickets, ticket):
    other = api.post(f"/tickets/{tickets[1]['id']}/assign", json={"holder_pubkey": HOLDER}).json()
    chain.height = ticket["lock_height"]
    response = release(public, ticket, spend(other))
    assert response.json()["errors"][0]["code"] == "not_this_ticket"


@pytest.mark.parametrize(
    "body",
    [
        [],
        {},
        {"tx_hex": ""},
        {"tx_hex": "zz"},
        {"tx_hex": "ABCD"},
        {"tx_hex": "0"},
        {"tx_hex": "00", "x": 1},
    ],
)
def test_malformed_bodies(public, ticket, body):
    response = public.post(f"/tickets/{ticket['id']}/souvenir", json=body)
    assert response.status_code == 422


def test_not_a_transaction(public, chain, ticket):
    chain.height = ticket["lock_height"]
    response = release(public, ticket, "ff" * 10)
    assert response.json()["errors"][0]["code"] == "invalid_tx"


def test_unassigned_void_and_unknown_tickets(public, api, tickets):
    assert public.get("/tickets/" + "00" * 32 + ":0/souvenir").status_code == 404
    unassigned = public.get(f"/tickets/{tickets[2]['id']}/souvenir")
    assert (unassigned.status_code, unassigned.json()["code"]) == (409, "ticket_not_assigned")
    assigned = api.post(
        f"/tickets/{tickets[3]['id']}/assign", json={"holder_pubkey": HOLDER}
    ).json()
    api.post(f"/tickets/{assigned['id']}/reissue")
    void = public.get(f"/tickets/{assigned['id']}/souvenir")
    assert (void.status_code, void.json()["code"]) == (409, "ticket_void")


def test_a_ticket_without_lock_height(public, api, tickets):
    api.app.state.tickets.update(tickets[4]["id"], status="assigned", holder_pubkey=HOLDER)
    response = public.get(f"/tickets/{tickets[4]['id']}/souvenir")
    assert (response.status_code, response.json()["code"]) == (409, "no_lock_height")


def test_an_output_spent_elsewhere(public, chain, ticket):
    chain.height = ticket["lock_height"]
    chain.spent.add(ticket["outpoint"])
    response = release(public, ticket, spend(ticket))
    assert (response.status_code, response.json()["code"]) == (409, "output_spent")


def test_chain_failure_is_502_and_nothing_is_recorded(public, api, chain, ticket):
    chain.height = ticket["lock_height"]
    chain.fail_broadcast = True
    assert release(public, ticket, spend(ticket)).status_code == 502
    assert "released_txid" not in api.get(f"/tickets/{ticket['id']}").json()
