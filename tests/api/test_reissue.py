"""API-05: voiding a lost ticket and reissuing it."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from api_auth import GATE_TOKENS, ORGANIZER, bearer
from campus_tickets_api import create_app
from campus_tickets_api.chain import ChainError, MockChain
from campus_tickets_api.tickets.reissue import void_iri
from campus_tickets_model.iri import output_iri, ticket_iri
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, parse
from fastapi.testclient import TestClient
from openapi_schemas import errors

NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()
LOST, NEW = "02" + "ab" * 32, "03" + "cd" * 32
PROBLEM = "./schemas/error.schema.json"
REISSUE = "#/components/schemas/TicketReissue"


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
def assigned(api, tickets) -> dict:
    return api.post(f"/tickets/{tickets[0]['id']}/assign", json={"holder_pubkey": LOST}).json()


def test_reissue_voids_the_old_ticket_and_mints_a_replacement(api, chain, assigned):
    response = api.post(f"/tickets/{assigned['id']}/reissue")
    assert response.status_code == 200
    body = response.json()
    assert errors(REISSUE, body) == []
    new_id = f"{body['replacement_txid']}:{body['replacement_vout']}"
    assert body["voided_outpoint"] == assigned["outpoint"]
    assert body["voided"]["status"] == "void"
    assert body["voided"]["replaced_by"] == new_id
    assert body["replacement"] == {
        **body["replacement"],
        "id": new_id,
        "outpoint": new_id,
        "status": "unassigned",
        "event_id": assigned["event_id"],
        "replaces": assigned["id"],
        "holder_pubkey": None,
        "transfer_count": 0,
    }
    assert new_id in chain.unspent
    assert assigned["outpoint"] in chain.unspent  # the old output is not spent

    # The replacement is a normal ticket: assign it to the holder's new key.
    reassigned = api.post(f"/tickets/{new_id}/assign", json={"holder_pubkey": NEW})
    assert reassigned.status_code == 200
    assert reassigned.json()["holder_pubkey"] == NEW
    history = api.get(f"/tickets/{new_id}").json()["history"]
    assert [e["kind"] for e in history] == ["mint", "assignment"]


def test_the_store_records_void_and_replaced_by(api, assigned):
    body = api.post(f"/tickets/{assigned['id']}/reissue").json()
    new_id = body["replacement"]["id"]
    store = api.app.state.store
    graph = store.get_graph(str(void_iri(assigned["id"])))
    old, new = ticket_iri(assigned["id"]), ticket_iri(new_id)
    assert graph.value(old, CT.replacedBy) == new
    assert str(graph.value(old, CT.ticketStatus)) == "void"
    activity = void_iri(assigned["id"])
    assert graph.value(activity, PROV.used) == output_iri(assigned["outpoint"])
    assert (activity, CT.ticket, old) in graph

    doc = parse(api.get(f"/ticket/{assigned['id']}", headers={"Accept": "text/turtle"}).text)
    assert doc.value(old, CT.replacedBy) == new
    assert {str(v) for v in doc.objects(old, CT.ticketStatus)} == {"void"}
    new_doc = parse(api.get(f"/ticket/{new_id}", headers={"Accept": "text/turtle"}).text)
    assert new_doc.value(new, PROV.wasRevisionOf) == old


@pytest.mark.parametrize(
    ("prepare", "code"),
    [
        ("unassigned", "ticket_not_assigned"),
        ("used", "ticket_used"),
        ("void", "ticket_void"),
    ],
)
def test_only_assigned_unused_tickets_are_reissued(api, tickets, assigned, prepare, code):
    if prepare == "unassigned":
        ticket_id = tickets[1]["id"]
    elif prepare == "used":
        ticket_id = assigned["id"]
        api.app.state.tickets.check_in(ticket_id, datetime.fromtimestamp(NOW, UTC))
    else:
        ticket_id = assigned["id"]
        api.post(f"/tickets/{ticket_id}/reissue")
    response = api.post(f"/tickets/{ticket_id}/reissue")
    assert response.status_code == 409
    assert errors(PROBLEM, response.json()) == []
    assert response.json()["code"] == code


def test_a_spent_old_output_is_a_conflict(api, chain, assigned):
    del chain.unspent[assigned["outpoint"]]  # it moved on chain
    response = api.post(f"/tickets/{assigned['id']}/reissue")
    assert response.status_code == 409
    assert response.json()["code"] == "output_spent"
    assert api.get(f"/tickets/{assigned['id']}").json()["status"] == "assigned"


def test_chain_failure_is_502_and_changes_nothing(api, chain, assigned, monkeypatch):
    def broken(*args):
        raise ChainError("node down")

    monkeypatch.setattr(chain, "reissue", broken)
    response = api.post(f"/tickets/{assigned['id']}/reissue")
    assert response.status_code == 502
    assert response.json()["code"] == "chain_error"
    assert api.get(f"/tickets/{assigned['id']}").json()["status"] == "assigned"


def test_reissue_needs_the_organizer_role(api, assigned):
    assert (
        api.post(f"/tickets/{assigned['id']}/reissue", headers={"Authorization": ""}).status_code
        == 401
    )
    assert (
        api.post(
            f"/tickets/{assigned['id']}/reissue", headers=bearer(GATE_TOKENS["north-1"])
        ).status_code
        == 403
    )


def test_unknown_ticket_is_404(api):
    assert api.post(f"/tickets/{'dd' * 32}:0/reissue").status_code == 404
