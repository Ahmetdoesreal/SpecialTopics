"""API-09: random transfer histories through the HTTP API, checked against a model.

Hypothesis runs sequences of: ask for a transfer (any key, prices around the cap
and the original price), sign it as the holder or as someone else, approve or
reject a flagged one, sign again, and let time pass. After every step the API
must agree with a small model of the rules:

* a ticket moves at most three times; the third transfer goes through, a fourth
  request is refused with ``max_transfers_reached``;
* a price equal to the cap (and, for an event whose cap is its price, equal to
  the original price) is accepted; one more is refused;
* a ticket has at most one open request, and only open requests hold fee inputs;
* holder, count and history (with prices) match the moves that were made.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from api_auth import ORGANIZER, registry
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_api.rules import MAX_TRANSFERS
from campus_tickets_api.transfers.flags import RAPID_RESALE_S
from fastapi.testclient import TestClient
from hypothesis import event, settings
from hypothesis import strategies as st
from hypothesis.stateful import (
    RuleBasedStateMachine,
    initialize,
    invariant,
    precondition,
    rule,
)
from test_rules_properties import expected_codes

KEYS = ["02" + "aa" * 32, "03" + "bb" * 32, "02" + "cc" * 32, "03" + "dd" * 32, "02" + "ee" * 32]
# Keys nobody held yet, for resales that should go straight through.
FRESH = [f"0{2 + i % 2}{i:02x}" + "11" * 31 for i in range(12)]
START = datetime(2027, 5, 1, 10, tzinfo=UTC)
EVENTS = {
    # Equal price: the cap is the original price.
    "equal": {"price": 20000, "resale_cap": 20000},
    "capped": {"price": 25000, "resale_cap": 20000},
}
TICKETS = 2


class Clock:
    def __init__(self) -> None:
        self.now = START.timestamp()

    def __call__(self) -> float:
        return self.now


class TransferMachine(RuleBasedStateMachine):
    @initialize(kind=st.sampled_from(sorted(EVENTS)))
    def setup(self, kind):
        self.clock = Clock()
        self.chain = MockChain()
        self.api = TestClient(
            create_app(chain=self.chain, clock=self.clock, tokens=registry()), headers=ORGANIZER
        )
        self.event = EVENTS[kind]
        created = self.api.post(
            "/events",
            json={
                "name": f"Özellik testi {kind}",
                "starts_at": "2027-05-14T15:00:00Z",
                "ends_at": "2027-05-14T20:00:00Z",
                "capacity": TICKETS,
                "currency": "TRY",
                **self.event,
            },
        )
        assert created.status_code == 201, created.text
        event_id = created.json()["id"]
        assert self.api.post(f"/events/{event_id}/mint").status_code in (200, 201, 202)
        ids = [t["id"] for t in self.api.get("/tickets", params={"event_id": event_id}).json()]
        assert len(ids) == TICKETS
        self.model = {}
        for ticket_id, holder in zip(ids, KEYS, strict=False):
            response = self.api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": holder})
            assert response.status_code == 200, response.text
            self.model[ticket_id] = {
                "holder": holder,
                "count": 0,
                "seen": {holder},
                "last_move": self.clock.now,
                "open": None,
                "prices": [],
                "holders": [],  # the key each transfer went to, in order
            }
        self.ids = ids
        self.completed = []  # ids of completed transfers, to sign them again

    # --- helpers ------------------------------------------------------------------------------

    def _ticket(self, index):
        ticket_id = self.ids[index % TICKETS]
        return ticket_id, self.model[ticket_id]

    def _open(self, status):
        return [
            i
            for i, t in enumerate(self.ids)
            if (self.model[t]["open"] or {}).get("status") == status
        ]

    def _moved(self, ticket_id, transfer):
        state = self.model[ticket_id]
        state["holder"] = transfer["to"]
        state["count"] += 1
        state["seen"].add(transfer["to"])
        state["last_move"] = self.clock.now
        if state["count"] == MAX_TRANSFERS:
            event("a third transfer completed")
        state["prices"].append(transfer["price"])
        state["holders"].append(transfer["to"])
        state["open"] = None

    def _flags(self, state, to):
        flags = []
        if self.clock.now - state["last_move"] < RAPID_RESALE_S:
            flags.append("rapid_resale")
        if to in state["seen"] - {state["holder"]}:
            flags.append("bounce_back")
        return flags

    # --- rules --------------------------------------------------------------------------------

    @rule(
        index=st.integers(0, TICKETS - 1),
        to=st.sampled_from(KEYS),
        price=st.one_of(
            st.sampled_from([0, 19999, 20000, 20001, 24999, 25000, 25001]),
            st.integers(0, 30000),
        ),
    )
    def ask(self, index, to, price):
        ticket_id, state = self._ticket(index)
        response = self.api.post(
            f"/tickets/{ticket_id}/transfers", json={"to_pubkey": to, "price": price}
        )
        ticket = {
            "status": "assigned",
            "holder_pubkey": state["holder"],
            "transfer_count": state["count"],
        }
        codes = expected_codes(ticket, self.event, to, price)
        if "max_transfers_reached" in codes:
            event("a fourth transfer was refused")
        if codes:
            assert response.status_code == 422, response.text
            assert [e["code"] for e in response.json()["errors"]] == codes
        elif state["open"] is not None:
            assert response.status_code == 409, response.text
            assert response.json()["code"] == "transfer_pending"
        else:
            assert response.status_code == 201, response.text
            body = response.json()
            assert body["transfer_number"] == state["count"] + 1 <= MAX_TRANSFERS
            if price == self.event["resale_cap"]:
                event("a price equal to the cap was accepted")
            assert (body["from_pubkey"], body["to_pubkey"], body["price"]) == (
                state["holder"],
                to,
                price,
            )
            state["open"] = {
                "id": body["id"],
                "status": "pending",
                "to": to,
                "price": price,
                "psbt": body["psbt"],
            }

    @precondition(lambda self: self._open("pending"))
    @rule(data=st.data())
    def sign(self, data, index=None):
        if index is None:
            index = data.draw(st.sampled_from(self._open("pending")))
        ticket_id, state = self._ticket(index)
        transfer = state["open"]
        signed = MockChain.sign_as_holder(transfer["psbt"], state["holder"])
        response = self.api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": signed})
        flags = self._flags(state, transfer["to"])
        if flags:
            assert response.status_code == 202, response.text
            body = response.json()
            assert body["status"] == "flagged"
            assert [f["code"] for f in body["flags"]] == flags
            transfer["status"] = "flagged"
        else:
            assert response.status_code == 200, response.text
            assert response.json()["status"] == "completed"
            self.completed.append(transfer["id"])
            self._moved(ticket_id, transfer)

    @precondition(lambda self: self._open("pending"))
    @rule(data=st.data(), signer=st.sampled_from(KEYS))
    def sign_as_someone_else(self, data, signer):
        index = data.draw(st.sampled_from(self._open("pending")))
        _, state = self._ticket(index)
        if signer == state["holder"]:
            return
        transfer = state["open"]
        signed = MockChain.sign_as_holder(transfer["psbt"], signer)
        response = self.api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": signed})
        assert response.status_code == 422, response.text
        assert response.json()["errors"][0]["code"] == "bad_holder_signature"

    @precondition(lambda self: self._open("flagged"))
    @rule(data=st.data(), approve=st.booleans())
    def decide(self, data, approve):
        index = data.draw(st.sampled_from(self._open("flagged")))
        ticket_id, state = self._ticket(index)
        transfer = state["open"]
        response = self.api.post(
            f"/transfers/{transfer['id']}/{'approve' if approve else 'reject'}"
        )
        assert response.status_code == 200, response.text
        if approve:
            assert response.json()["status"] == "completed"
            self.completed.append(transfer["id"])
            self._moved(ticket_id, transfer)
        else:
            assert response.json()["status"] == "rejected"
            state["open"] = None

    @precondition(lambda self: self._open("pending"))
    @rule(data=st.data())
    def approve_a_pending_one(self, data):
        index = data.draw(st.sampled_from(self._open("pending")))
        _, state = self._ticket(index)
        response = self.api.post(f"/transfers/{state['open']['id']}/approve")
        assert response.status_code == 409
        assert response.json()["code"] == "transfer_not_flagged"

    @precondition(lambda self: self.completed)
    @rule(data=st.data())
    def sign_a_completed_one_again(self, data):
        transfer_id = data.draw(st.sampled_from(self.completed))
        transfer = self.api.get(f"/transfers/{transfer_id}").json()
        signed = MockChain.sign_as_holder(transfer["psbt"], transfer["from_pubkey"])
        response = self.api.post(f"/transfers/{transfer_id}/psbt", json={"psbt": signed})
        assert response.status_code == 409
        assert response.json()["code"] == "transfer_not_pending"

    @rule(
        index=st.integers(0, TICKETS - 1),
        price=st.sampled_from(["cap", "original", "zero", "below"]),
    )
    def resell_later(self, index, price):
        """Wait past the rapid-resale window and sell to a new key at an edge price.

        Steers the run to the edges: the third transfer goes through and the
        fourth is refused, at a price equal to the cap (or the original price).
        """
        ticket_id, state = self._ticket(index)
        if state["open"] is not None:
            return
        self.clock.now += RAPID_RESALE_S + 60
        to = next(k for k in FRESH if all(k not in t["seen"] for t in self.model.values()))
        amount = {
            "cap": self.event["resale_cap"],
            "original": self.event["price"],
            "zero": 0,
            "below": self.event["resale_cap"] - 1,
        }[price]
        self.ask(index, to, amount)
        if state["open"] is not None:
            self.sign(None, index=index)

    @rule(minutes=st.sampled_from([1, 30, 59, 60, 61, 180]))
    def wait(self, minutes):
        self.clock.now += timedelta(minutes=minutes).total_seconds()

    # --- invariants ---------------------------------------------------------------------------

    @invariant()
    def the_api_agrees_with_the_model(self):
        if not hasattr(self, "model"):
            return
        open_total = 0
        for ticket_id, state in self.model.items():
            ticket = self.api.get(f"/tickets/{ticket_id}").json()
            assert ticket["holder_pubkey"] == state["holder"]
            assert ticket["transfer_count"] == state["count"] <= MAX_TRANSFERS
            moves = [e for e in ticket["history"] if e["kind"] == "transfer"]
            assert [e["holder_pubkey"] for e in moves] == state["holders"]
            assert [e["price"] for e in moves] == state["prices"]
            assert all(p <= self.event["resale_cap"] for p in state["prices"])
            open_requests = [
                r
                for r in self.api.app.state.transfers.for_ticket(ticket_id)
                if r["status"] in ("pending", "flagged")
            ]
            assert len(open_requests) <= 1
            assert [r["id"] for r in open_requests] == (
                [state["open"]["id"]] if state["open"] else []
            )
            open_total += len(open_requests)
        # Fee inputs are held only for open requests: none leak from refused or rejected ones.
        assert len(self.chain.locked_psbts) == open_total


# Long enough for three transfers per ticket, with refusals and waits in between.
TestTransferHistories = TransferMachine.TestCase
TestTransferHistories.settings = settings(max_examples=25, stateful_step_count=40)
