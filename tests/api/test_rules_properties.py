"""API-09: property-based tests of the resale rules (``rules.check_transfer``).

An independent oracle below restates the rules from contracts/bitcoin-params.json;
Hypothesis generates tickets, events, prices and keys, with weight on the edges:
a price equal to the cap or to the original price, the cap equal to the price, the
third transfer and the fourth. A second group throws arbitrary JSON bodies at
``POST /tickets/{id}/transfers``: the API answers 201, 409 or 422 and never 500.
"""

from __future__ import annotations

import copy

import pytest
from api_auth import ORGANIZER, registry
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.rules import MAX_TRANSFERS, check_transfer, next_transfer_number
from fastapi.testclient import TestClient
from hypothesis import assume, event, example, given
from hypothesis import strategies as st
from openapi_schemas import errors

KEYS = ["02" + "aa" * 32, "03" + "bb" * 32, "02" + "cc" * 32, "03" + "dd" * 32]
STATUSES = ["unassigned", "assigned", "used", "void"]
PRICE_CODES = {"price_above_resale_cap", "price_above_original"}

# --- the oracle ------------------------------------------------------------------------------


def expected_codes(ticket, event, to_pubkey, price) -> list[str]:
    """The rules, written again from the contract: what must be refused, in this order."""
    codes = []
    if ticket["status"] == "used" or ticket.get("checked_in_at"):
        codes.append("ticket_used")
    elif ticket["status"] == "void":
        codes.append("ticket_void")
    elif ticket.get("released_txid"):
        codes.append("ticket_released")
    elif ticket["status"] != "assigned" or not ticket.get("holder_pubkey"):
        codes.append("ticket_unassigned")
    if ticket.get("transfer_count", 0) >= event.get("max_transfers", MAX_TRANSFERS):
        codes.append("max_transfers_reached")
    if price > event["resale_cap"]:
        codes.append("price_above_resale_cap")
    elif price > event["price"]:
        codes.append("price_above_original")
    if to_pubkey == ticket.get("holder_pubkey"):
        codes.append("same_holder")
    return codes


# --- strategies ------------------------------------------------------------------------------

money = st.integers(min_value=0, max_value=10_000_000)


@st.composite
def events(draw, *, valid=True):
    """An event; valid ones keep resale_cap <= price (MODEL-03), often exactly equal."""
    price = draw(money)
    if valid:
        cap = draw(st.one_of(st.just(price), st.integers(0, price)))
    else:
        cap = draw(money)
    event = {"price": price, "resale_cap": cap}
    if draw(st.booleans()):
        event["max_transfers"] = MAX_TRANSFERS
    return event


@st.composite
def tickets(draw, *, status=None):
    status = status or draw(st.sampled_from(STATUSES))
    ticket = {"status": status, "transfer_count": draw(st.integers(0, MAX_TRANSFERS + 2))}
    if status != "unassigned" or draw(st.booleans()):
        ticket["holder_pubkey"] = draw(st.sampled_from(KEYS))
    if draw(st.integers(0, 9)) == 0:
        ticket["checked_in_at"] = "2027-05-14T18:00:00Z"
    if draw(st.integers(0, 9)) == 0:
        ticket["released_txid"] = "ab" * 32
    return ticket


def prices_near(event):
    """Prices around the edges of ``event``: 0, the cap, the original price, one either side."""
    edges = {0, event["resale_cap"], event["price"]}
    edges |= {p + d for p in (event["resale_cap"], event["price"]) for d in (-1, 1)}
    return st.one_of(st.sampled_from(sorted(p for p in edges if p >= 0)), money)


# --- properties of check_transfer ------------------------------------------------------------


@given(data=st.data(), event=events(valid=False), ticket=tickets())
def test_the_rules_match_the_oracle(data, event, ticket):
    to = data.draw(st.sampled_from(KEYS))
    price = data.draw(prices_near(event))
    found = check_transfer(ticket, event, to_pubkey=to, price=price)
    assert [v.code for v in found] == expected_codes(ticket, event, to, price)


@given(data=st.data(), event=events(valid=False), ticket=tickets())
def test_violations_are_well_formed_and_checking_changes_nothing(data, event, ticket):
    to = data.draw(st.sampled_from(KEYS))
    price = data.draw(prices_near(event))
    before = copy.deepcopy((ticket, event))
    found = check_transfer(ticket, event, to_pubkey=to, price=price)
    assert (ticket, event) == before  # a pure check
    codes = [v.code for v in found]
    assert len(codes) == len(set(codes))
    assert len(PRICE_CODES & set(codes)) <= 1  # one price complaint, the stricter one
    for violation in found:
        assert violation.field in ("", "/price", "/to_pubkey")
        assert violation.message
        assert violation.as_error() == {
            "field": violation.field,
            "code": violation.code,
            "message": violation.message,
        }


@example(price=25000, cap=25000)
@example(price=0, cap=0)
@given(price=money, cap=money)
def test_a_price_equal_to_the_cap_or_the_original_is_allowed(price, cap):
    """Equal price (eşit fiyat): selling at exactly the cap, or at what you paid, is fine."""
    assume(cap <= price)
    ticket = {"status": "assigned", "holder_pubkey": KEYS[0], "transfer_count": 0}
    event = {"price": price, "resale_cap": cap}
    assert check_transfer(ticket, event, to_pubkey=KEYS[1], price=cap) == []
    one_more = [v.code for v in check_transfer(ticket, event, to_pubkey=KEYS[1], price=cap + 1)]
    assert one_more == ["price_above_resale_cap"]
    if cap == price:  # the cap is the original price: equal is allowed, one more is not
        assert check_transfer(ticket, event, to_pubkey=KEYS[1], price=price) == []


@given(event=events(), a=money, b=money)
def test_a_lower_price_is_never_refused_when_a_higher_one_is_allowed(event, a, b):
    low, high = sorted((a, b))
    ticket = {"status": "assigned", "holder_pubkey": KEYS[0], "transfer_count": 0}
    if not check_transfer(ticket, event, to_pubkey=KEYS[1], price=high):
        assert check_transfer(ticket, event, to_pubkey=KEYS[1], price=low) == []


@given(event=events(), count=st.integers(0, MAX_TRANSFERS + 3), data=st.data())
def test_the_third_transfer_is_allowed_and_the_fourth_is_not(event, count, data):
    price = data.draw(st.integers(0, event["resale_cap"]))
    ticket = {"status": "assigned", "holder_pubkey": KEYS[0], "transfer_count": count}
    codes = [v.code for v in check_transfer(ticket, event, to_pubkey=KEYS[1], price=price)]
    if count < MAX_TRANSFERS:
        assert codes == []
        assert next_transfer_number(ticket) == count + 1 <= MAX_TRANSFERS
    else:
        assert codes == ["max_transfers_reached"]
    if count == MAX_TRANSFERS - 1:
        assert next_transfer_number(ticket) == 3  # the third transfer is the last one


@given(ticket=tickets(status="assigned"), event=events())
def test_a_ticket_never_goes_to_the_key_that_holds_it(ticket, event):
    found = check_transfer(ticket, event, to_pubkey=ticket["holder_pubkey"], price=0)
    assert "same_holder" in [v.code for v in found]


# --- the HTTP endpoint never fails on odd bodies ----------------------------------------------

EVENT = {
    "name": "Bahar Şenliği 2027",
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "capacity": 2,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 25000,  # cap equal to the price
}
PROBLEM = "./schemas/error.schema.json"
NOW = 1_809_165_600  # 2027-05-01T10:00:00Z, before the event


@pytest.fixture(scope="module")
def ticket_api():
    api = TestClient(
        create_app(chain=MockChain(), clock=lambda: NOW, tokens=registry()), headers=ORGANIZER
    )
    created = api.post("/events", json=EVENT)
    assert created.status_code == 201, created.text
    event = created.json()
    assert api.post(f"/events/{event['id']}/mint").status_code in (200, 201, 202)
    first = api.get("/tickets", params={"event_id": event["id"]}).json()[0]["id"]
    api.post(f"/tickets/{first}/assign", json={"holder_pubkey": KEYS[0]})
    return api, first


json_values = st.recursive(
    st.none()
    | st.booleans()
    | st.integers()
    | st.floats(allow_nan=False, allow_infinity=False)
    | st.text(max_size=80),
    lambda inner: st.lists(inner, max_size=4)
    | st.dictionaries(st.text(max_size=12), inner, max_size=4),
    max_leaves=12,
)
valid_bodies = st.fixed_dictionaries(
    {"to_pubkey": st.sampled_from(KEYS[1:]), "price": st.integers(0, EVENT["resale_cap"])}
)
bodies = st.one_of(
    valid_bodies,
    json_values,
    st.fixed_dictionaries(
        {"to_pubkey": st.one_of(st.sampled_from(KEYS), st.text(max_size=70), st.integers())},
        optional={
            "price": st.one_of(
                st.sampled_from([-1, 0, 24999, 25000, 25001]),
                st.integers(),
                st.floats(allow_nan=False, allow_infinity=False),
                st.text(max_size=8),
                st.booleans(),
            ),
            "extra": json_values,
        },
    ),
)


@given(body=bodies)
def test_any_body_gets_a_problem_or_a_request_never_a_500(ticket_api, body):
    api, ticket_id = ticket_api
    response = api.post(f"/tickets/{ticket_id}/transfers", json=body)
    assert response.status_code in (201, 409, 422), response.text
    event(f"HTTP {response.status_code}")
    if response.status_code == 201:
        created = response.json()
        assert (created["to_pubkey"], created["price"]) == (body["to_pubkey"], body["price"])
        assert created["price"] <= EVENT["resale_cap"]
        assert isinstance(created["price"], int) and not isinstance(created["price"], bool)
        # Free the ticket for the next example: the request is dropped as if it expired.
        api.app.state.transfers.set_status(created["id"], "rejected")
    else:
        assert errors(PROBLEM, response.json()) == []
