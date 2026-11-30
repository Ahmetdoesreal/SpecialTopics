"""API-09: concurrent requests, as property tests.

Hypothesis chooses how many clients race and what each sends; a barrier
releases them together. Whatever the mix, the outcome must be what one
client at a time would get, with a single winner:

* many transfer requests for one ticket: the invalid ones get the same 422
  as alone; of the valid ones exactly one is created, the rest get 409, and
  only that one holds fee inputs;
* the same signed PSBT handed in many times: one completes, the ticket moves once;
* approve and reject racing on a flagged transfer: one decision wins;
* the third transfer requested many times: one is created; once it is done,
  every further request is refused;
* one ticket assigned to many keys at once: one key gets it;
* requests for different tickets do not block each other.
"""

from __future__ import annotations

import threading
from datetime import UTC, datetime

from api_auth import ORGANIZER, registry
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.rules import MAX_TRANSFERS
from campus_tickets_api.transfers.flags import RAPID_RESALE_S
from fastapi.testclient import TestClient
from hypothesis import given, settings
from hypothesis import strategies as st
from test_rules_properties import expected_codes

KEYS = [f"0{2 + i % 2}{i:02x}" + "aa" * 31 for i in range(16)]
START = datetime(2027, 5, 1, 10, tzinfo=UTC)
EVENT = {
    "name": "Eşzamanlılık",
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "currency": "TRY",
    "price": 20000,
    "resale_cap": 20000,  # equal price
}
RACE = settings(max_examples=20)


class Clock:
    def __init__(self) -> None:
        self.now = START.timestamp()

    def __call__(self) -> float:
        return self.now

    def later(self, seconds: float) -> None:
        self.now += seconds


class World:
    """A fresh API with ``tickets`` minted tickets, the first ``assigned`` of them assigned."""

    def __init__(self, tickets: int = 1, assigned: int = 1) -> None:
        self.clock = Clock()
        self.chain = MockChain()
        self.api = TestClient(
            create_app(chain=self.chain, clock=self.clock, tokens=registry()), headers=ORGANIZER
        )
        event = self.api.post("/events", json={**EVENT, "capacity": tickets}).json()
        self.api.post(f"/events/{event['id']}/mint")
        self.ids = [
            t["id"] for t in self.api.get("/tickets", params={"event_id": event["id"]}).json()
        ]
        self.holders = {}
        for index in range(assigned):
            self.assign(self.ids[index], KEYS[index])
        self.clock.later(RAPID_RESALE_S + 60)  # no rapid-resale flag unless a test wants one

    def assign(self, ticket_id, key):
        response = self.api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": key})
        assert response.status_code == 200, response.text
        self.holders[ticket_id] = key

    def ticket(self, ticket_id):
        return self.api.get(f"/tickets/{ticket_id}").json()

    def ask(self, ticket_id, to, price=20000):
        return self.api.post(
            f"/tickets/{ticket_id}/transfers", json={"to_pubkey": to, "price": price}
        )

    def move(self, ticket_id, to):
        """A whole transfer, done one step at a time."""
        created = self.ask(ticket_id, to)
        assert created.status_code == 201, created.text
        transfer = created.json()
        signed = MockChain.sign_as_holder(transfer["psbt"], transfer["from_pubkey"])
        done = self.api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": signed})
        assert done.status_code == 200, done.text
        self.holders[ticket_id] = to
        self.clock.later(RAPID_RESALE_S + 60)

    def open_requests(self, ticket_id):
        return [
            r
            for r in self.api.app.state.transfers.for_ticket(ticket_id)
            if r["status"] in ("pending", "flagged")
        ]


def race(calls):
    """Run the calls at the same moment; their responses, in order."""
    barrier = threading.Barrier(len(calls))
    results = [None] * len(calls)

    def run(index, call):
        barrier.wait()
        results[index] = call()

    threads = [threading.Thread(target=run, args=(i, c)) for i, c in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert all(r is not None for r in results), "a request did not finish"
    return results


requests = st.lists(
    st.tuples(
        st.sampled_from(KEYS[:4]),  # KEYS[0] holds the ticket: same_holder
        st.sampled_from([0, 19999, 20000, 20001, 25000]),
    ),
    min_size=2,
    max_size=8,
)


@RACE
@given(bodies=requests)
def test_racing_transfer_requests_create_one(bodies):
    world = World()
    ticket_id = world.ids[0]
    responses = race(
        [lambda to=to, price=price: world.ask(ticket_id, to, price) for to, price in bodies]
    )
    ticket = {"status": "assigned", "holder_pubkey": KEYS[0], "transfer_count": 0}
    valid = 0
    for (to, price), response in zip(bodies, responses, strict=True):
        codes = expected_codes(ticket, EVENT, to, price)
        if codes:  # refused for its own reasons, exactly as when sent alone
            assert response.status_code == 422, response.text
            assert [e["code"] for e in response.json()["errors"]] == codes
        else:
            valid += 1
            assert response.status_code in (201, 409), response.text
            if response.status_code == 409:
                assert response.json()["code"] == "transfer_pending"
    created = [r for r in responses if r.status_code == 201]
    assert len(created) == min(valid, 1)
    assert [r["id"] for r in world.open_requests(ticket_id)] == [r.json()["id"] for r in created]
    assert len(world.chain.locked_psbts) == len(created)  # losers released their fee inputs


@RACE
@given(clients=st.integers(2, 6))
def test_the_same_signed_psbt_completes_once(clients):
    world = World()
    ticket_id = world.ids[0]
    transfer = world.ask(ticket_id, KEYS[1]).json()
    signed = MockChain.sign_as_holder(transfer["psbt"], KEYS[0])
    url = f"/transfers/{transfer['id']}/psbt"
    responses = race([lambda: world.api.post(url, json={"psbt": signed}) for _ in range(clients)])
    codes = sorted(r.status_code for r in responses)
    assert codes == [200] + [409] * (clients - 1)
    assert all(
        r.json()["code"] == "transfer_not_pending" for r in responses if r.status_code == 409
    )
    ticket = world.ticket(ticket_id)
    assert (ticket["holder_pubkey"], ticket["transfer_count"]) == (KEYS[1], 1)
    assert [e["kind"] for e in ticket["history"]].count("transfer") == 1
    assert world.chain.locked_psbts == set()


@RACE
@given(decisions=st.lists(st.sampled_from(["approve", "reject"]), min_size=2, max_size=6))
def test_one_decision_wins_on_a_flagged_transfer(decisions):
    world = World()
    ticket_id = world.ids[0]
    world.clock.later(-(RAPID_RESALE_S + 60))  # right after the sale: a rapid resale, flagged
    transfer = world.ask(ticket_id, KEYS[1]).json()
    signed = MockChain.sign_as_holder(transfer["psbt"], KEYS[0])
    flagged = world.api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": signed})
    assert flagged.status_code == 202, flagged.text
    responses = race(
        [lambda d=d: world.api.post(f"/transfers/{transfer['id']}/{d}") for d in decisions]
    )
    winners = [(d, r) for d, r in zip(decisions, responses, strict=True) if r.status_code == 200]
    assert len(winners) == 1
    assert all(r.status_code == 409 for r in responses if r.status_code != 200)
    decision, response = winners[0]
    ticket = world.ticket(ticket_id)
    if decision == "approve":
        assert response.json()["status"] == "completed"
        assert (ticket["holder_pubkey"], ticket["transfer_count"]) == (KEYS[1], 1)
    else:
        assert response.json()["status"] == "rejected"
        assert (ticket["holder_pubkey"], ticket["transfer_count"]) == (KEYS[0], 0)
    assert (
        world.api.get(f"/transfers/{transfer['id']}").json()["status"] == response.json()["status"]
    )
    assert world.chain.locked_psbts == set()


@RACE
@given(clients=st.integers(2, 6), price=st.sampled_from([0, 19999, 20000]))
def test_the_third_transfer_is_created_once_and_then_no_more(clients, price):
    world = World()
    ticket_id = world.ids[0]
    world.move(ticket_id, KEYS[1])
    world.move(ticket_id, KEYS[2])
    buyers = KEYS[3 : 3 + clients]
    responses = race([lambda to=to: world.ask(ticket_id, to, price) for to in buyers])
    created = [r.json() for r in responses if r.status_code == 201]
    assert len(created) == 1 and created[0]["transfer_number"] == MAX_TRANSFERS
    signed = MockChain.sign_as_holder(created[0]["psbt"], KEYS[2])
    done = world.api.post(f"/transfers/{created[0]['id']}/psbt", json={"psbt": signed})
    assert done.status_code == 200, done.text
    assert world.ticket(ticket_id)["transfer_count"] == MAX_TRANSFERS
    world.clock.later(RAPID_RESALE_S + 60)
    fourth = race([lambda to=to: world.ask(ticket_id, to, price) for to in KEYS[10 : 10 + clients]])
    for response in fourth:
        assert response.status_code == 422
        assert [e["code"] for e in response.json()["errors"]] == ["max_transfers_reached"]
    assert world.open_requests(ticket_id) == []


@RACE
@given(clients=st.integers(2, 6))
def test_one_key_gets_a_ticket_assigned_to_many_at_once(clients):
    world = World(tickets=1, assigned=0)
    ticket_id = world.ids[0]
    keys = KEYS[:clients]
    responses = race(
        [
            lambda key=key: world.api.post(
                f"/tickets/{ticket_id}/assign", json={"holder_pubkey": key}
            )
            for key in keys
        ]
    )
    winners = [key for key, r in zip(keys, responses, strict=True) if r.status_code == 200]
    assert len(winners) == 1
    assert all(
        r.json()["code"] == "ticket_not_unassigned" for r in responses if r.status_code != 200
    )
    ticket = world.ticket(ticket_id)
    assert ticket["holder_pubkey"] == winners[0]
    assert [e["kind"] for e in ticket["history"]].count("assignment") == 1


@RACE
@given(tickets=st.integers(2, 5))
def test_requests_for_different_tickets_do_not_block_each_other(tickets):
    world = World(tickets=tickets, assigned=tickets)
    responses = race(
        [lambda i=i: world.ask(world.ids[i], KEYS[8 + i], 20000) for i in range(tickets)]
    )
    assert [r.status_code for r in responses] == [201] * tickets
    assert len(world.chain.locked_psbts) == tickets
    for index, ticket_id in enumerate(world.ids):
        (open_request,) = world.open_requests(ticket_id)
        assert open_request["to_pubkey"] == KEYS[8 + index]
