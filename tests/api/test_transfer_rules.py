"""API-07: resale rules on transfer requests (price cap, 3 transfers, used tickets)."""

from __future__ import annotations

import threading
from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.rules import MAX_TRANSFERS, check_transfer, next_transfer_number
from campus_tickets_api.transfers.repository import (
    InMemoryTransferRepository,
    TransferPendingError,
)
from fastapi.testclient import TestClient
from openapi_schemas import errors
from test_contract_conformance import app_operations, contract_operations

REQUEST = "#/components/schemas/TransferRequest"
PROBLEM = "./schemas/error.schema.json"
ALICE, BOB, CAROL = "02" + "aa" * 32, "03" + "bb" * 32, "02" + "cc" * 32
NOW = int(datetime(2027, 5, 1, 10, tzinfo=UTC).timestamp())
EVENT = {
    "name": "Bahar Şenliği 2027",
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "capacity": 4,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 20000,
}


@pytest.fixture
def api() -> TestClient:
    return TestClient(create_app(chain=MockChain(), clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def ticket_id(api) -> str:
    """An event with minted tickets; the first one assigned to ALICE."""
    event = api.post("/events", json=EVENT).json()
    api.post(f"/events/{event['id']}/mint")
    ticket_id = api.get("/tickets", params={"event_id": event["id"]}).json()[0]["id"]
    assert (
        api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": ALICE}).status_code == 200
    )
    return ticket_id


def transfer(api, ticket_id, to=BOB, price=15000):
    return api.post(f"/tickets/{ticket_id}/transfers", json={"to_pubkey": to, "price": price})


def rule_codes(response) -> list[str]:
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "rule_violation"
    assert body["type"] == "/problems/rule-violation"
    assert errors(PROBLEM, body) == []
    return [e["code"] for e in body["errors"]]


def complete(api, ticket_id, to):
    """What API-08 will do once the PSBT is signed: the ticket moves, the count goes up."""
    ticket = api.app.state.tickets.get(ticket_id)
    api.app.state.tickets.update(
        ticket_id, holder_pubkey=to, transfer_count=ticket["transfer_count"] + 1
    )
    for request in api.app.state.transfers.for_ticket(ticket_id):
        if request["status"] == "pending":
            api.app.state.transfers.set_status(request["id"], "completed")


# --- Contract ----------------------------------------------------------------------


def test_operation_is_in_the_contract():
    ops = contract_operations(("/tickets/{ticket_id}/transfers",))
    assert ops == {("POST", "/tickets/{ticket_id}/transfers"): "requestTicketTransfer"}
    assert ops.items() <= app_operations().items()


def test_accepted_request(api, ticket_id):
    response = transfer(api, ticket_id, price=20000)  # exactly the cap is fine
    assert response.status_code == 201
    request = response.json()
    assert errors(REQUEST, request) == []
    assert request["ticket_id"] == ticket_id
    assert (request["from_pubkey"], request["to_pubkey"]) == (ALICE, BOB)
    assert (request["price"], request["currency"]) == (20000, "TRY")
    assert (request["status"], request["transfer_number"]) == ("pending", 1)
    assert request["created_at"] == "2027-05-01T10:00:00Z"
    stored = api.app.state.transfers.get(request["id"])
    assert {k: v for k, v in stored.items() if not k.startswith("_")} == request
    assert request["psbt"] and len(request["txid"]) == 64  # API-08: the PSBT to sign


def test_a_gift_is_allowed(api, ticket_id):
    assert transfer(api, ticket_id, price=0).status_code == 201


# --- Price -------------------------------------------------------------------------


@pytest.mark.parametrize(("price", "ok"), [(19999, True), (20000, True), (20001, False)])
def test_price_cap_boundary(api, ticket_id, price, ok):
    response = transfer(api, ticket_id, price=price)
    if ok:
        assert response.status_code == 201
    else:
        assert rule_codes(response) == ["price_above_resale_cap"]
        assert response.json()["errors"][0]["field"] == "/price"


def test_price_above_the_original_is_refused_even_if_the_cap_were_higher():
    # The API never stores resale_cap > price, but the rule does not rely on that.
    ticket = {"status": "assigned", "holder_pubkey": ALICE, "transfer_count": 0}
    event = {"price": 10000, "resale_cap": 50000, "max_transfers": 3}
    found = check_transfer(ticket, event, to_pubkey=BOB, price=20000)
    assert [v.code for v in found] == ["price_above_original"]


# --- Transfer count -------------------------------------------------------------------


def test_three_transfers_then_no_more(api, ticket_id):
    holders = [BOB, CAROL, ALICE]
    for number, to in enumerate(holders, start=1):
        response = transfer(api, ticket_id, to=to)
        assert response.status_code == 201, response.text
        assert response.json()["transfer_number"] == number
        complete(api, ticket_id, to)
    assert api.app.state.tickets.get(ticket_id)["transfer_count"] == MAX_TRANSFERS
    assert rule_codes(transfer(api, ticket_id, to=BOB)) == ["max_transfers_reached"]


def test_the_first_assignment_does_not_count(api, ticket_id):
    assert api.get(f"/tickets/{ticket_id}").json()["transfer_count"] == 0
    assert next_transfer_number(api.app.state.tickets.get(ticket_id)) == 1


# --- Ticket state ----------------------------------------------------------------------


def test_used_ticket_cannot_be_transferred(api, ticket_id):
    api.app.state.tickets.check_in(ticket_id, datetime(2027, 5, 14, 18, tzinfo=UTC))
    assert rule_codes(transfer(api, ticket_id)) == ["ticket_used"]


def test_checked_in_flag_alone_blocks_the_transfer(api, ticket_id):
    """v1 test seed: a ticket marked checked in but whose status was not updated."""
    api.app.state.tickets.update(ticket_id, checked_in_at="2027-05-14T18:00:00Z")
    assert rule_codes(transfer(api, ticket_id)) == ["ticket_used"]


def test_void_and_unassigned_tickets(api, ticket_id):
    unassigned = api.get("/tickets").json()[1]["id"]
    assert rule_codes(transfer(api, unassigned)) == ["ticket_unassigned"]
    api.app.state.tickets.update(ticket_id, status="void")
    assert rule_codes(transfer(api, ticket_id)) == ["ticket_void"]


def test_same_holder(api, ticket_id):
    response = transfer(api, ticket_id, to=ALICE)
    assert rule_codes(response) == ["same_holder"]
    assert response.json()["errors"][0]["field"] == "/to_pubkey"


def test_every_broken_rule_is_reported(api, ticket_id):
    api.app.state.tickets.update(ticket_id, status="used", transfer_count=3)
    codes = rule_codes(transfer(api, ticket_id, to=ALICE, price=99999))
    assert codes == [
        "ticket_used",
        "max_transfers_reached",
        "price_above_resale_cap",
        "same_holder",
    ]


# --- Requests -----------------------------------------------------------------------------


def test_one_pending_request_per_ticket(api, ticket_id):
    first = transfer(api, ticket_id).json()
    response = transfer(api, ticket_id, to=CAROL)
    assert response.status_code == 409
    assert response.json()["code"] == "transfer_pending"
    assert first["id"] in response.json()["detail"]
    assert errors(PROBLEM, response.json()) == []
    api.app.state.transfers.set_status(first["id"], "cancelled")
    assert transfer(api, ticket_id, to=CAROL).status_code == 201


def test_concurrent_requests_create_one(api, ticket_id):
    barrier = threading.Barrier(6)
    codes = []

    def send():
        barrier.wait()
        codes.append(transfer(api, ticket_id).status_code)

    threads = [threading.Thread(target=send) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(codes) == [201] + [409] * 5


def test_rules_are_checked_before_the_pending_conflict(api, ticket_id):
    transfer(api, ticket_id)
    assert rule_codes(transfer(api, ticket_id, price=30000)) == ["price_above_resale_cap"]


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({}, {"/to_pubkey": "required", "/price": "required"}),
        ({"to_pubkey": "04" + "aa" * 32, "price": 1}, {"/to_pubkey": "invalid_pubkey"}),
        ({"to_pubkey": BOB, "price": -1}, {"/price": "invalid_money"}),
        ({"to_pubkey": BOB, "price": 1.5}, {"/price": "invalid_money"}),
        ({"to_pubkey": BOB, "price": True}, {"/price": "invalid_money"}),
        ({"to_pubkey": BOB, "price": "100"}, {"/price": "invalid_money"}),
        ({"to_pubkey": BOB, "price": 1, "from": ALICE}, {"/from": "unknown_field"}),
        ([BOB], {"": "invalid_body"}),
    ],
)
def test_malformed_bodies(api, ticket_id, body, expected):
    response = api.post(f"/tickets/{ticket_id}/transfers", json=body)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"
    assert {e["field"]: e["code"] for e in response.json()["errors"]} == expected
    assert api.app.state.transfers.for_ticket(ticket_id) == []


def test_unknown_ticket_is_404_even_with_a_bad_body(api):
    response = api.post(f"/tickets/{'ff' * 32}:0/transfers", json={})
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []


def test_repository_rules():
    repo = InMemoryTransferRepository(new_id=iter(["r1", "r2"]).__next__)
    fields = {
        "ticket_id": "t",
        "from_pubkey": ALICE,
        "to_pubkey": BOB,
        "price": 1,
        "currency": "TRY",
        "transfer_number": 1,
    }
    first = repo.create(**fields, created_at="2027-05-01T10:00:00Z")
    assert first["id"] == "r1"
    with pytest.raises(TransferPendingError):
        repo.create(**fields, created_at="2027-05-01T10:01:00Z")
    repo.set_status("r1", "rejected")
    repo.create(**fields, created_at="2027-05-01T10:02:00Z")
    assert [r["id"] for r in repo.for_ticket("t")] == ["r1", "r2"]
    with pytest.raises(ValueError):
        repo.set_status("r1", "done")
    first["status"] = "changed"
    assert repo.get("r1")["status"] == "rejected"  # copies, not aliases
