"""API-05: content negotiation on /tickets/{id} and the /ticket and /tx IRI documents."""

from __future__ import annotations

import json
from datetime import UTC, datetime

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.chain import MockChain
from campus_tickets_model.iri import output_iri, ticket_iri, tx_iri
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, parse
from fastapi.testclient import TestClient
from openapi_schemas import errors
from rdflib import RDF, Literal

NOW = datetime(2027, 5, 1, tzinfo=UTC).timestamp()
BUYER = "02" + "ab" * 32
PROBLEM = "./schemas/error.schema.json"
TICKET = "#/components/schemas/Ticket"
FORMATS = {
    "application/ld+json": "json-ld",
    "text/turtle": "turtle",
    "application/n-triples": "nt",
}


@pytest.fixture
def api() -> TestClient:
    return TestClient(create_app(chain=MockChain(), clock=lambda: NOW), headers=ORGANIZER)


@pytest.fixture
def ticket(api, event_input) -> dict:
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint")
    ticket_id = api.get("/tickets", params={"event_id": event_id}).json()[0]["id"]
    return api.post(f"/tickets/{ticket_id}/assign", json={"holder_pubkey": BUYER}).json()


def get(api, path, accept=None):
    return api.get(path, headers={"Accept": accept} if accept else {})


@pytest.mark.parametrize("accept", [None, "*/*", "application/json", "text/html, */*;q=0.1"])
def test_json_is_the_default_and_carries_the_history(api, ticket, accept):
    response = get(api, f"/tickets/{ticket['id']}", accept)
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    body = response.json()
    assert errors(TICKET, body) == []
    mint, assignment = body["history"]
    assert mint == {
        "kind": "mint",
        "txid": ticket["id"].split(":")[0],
        "outpoint": ticket["id"],
        "holder_pubkey": None,
        "at": "2027-05-01T00:00:00Z",
        "spent": True,
    }
    assert assignment["kind"] == "assignment"
    assert assignment["outpoint"] == ticket["outpoint"]
    assert (assignment["holder_pubkey"], assignment["spent"]) == (BUYER, False)


def test_an_unassigned_ticket_has_only_its_mint(api, event_input):
    event_id = api.post("/events", json=event_input).json()["id"]
    api.post(f"/events/{event_id}/mint")
    ticket_id = api.get("/tickets", params={"event_id": event_id}).json()[7]["id"]
    history = api.get(f"/tickets/{ticket_id}").json()["history"]
    assert [(e["kind"], e["outpoint"], e["spent"]) for e in history] == [("mint", ticket_id, False)]


@pytest.mark.parametrize(("media_type", "fmt"), FORMATS.items())
def test_rdf_documents_on_request(api, ticket, media_type, fmt):
    for path in (f"/tickets/{ticket['id']}", f"/ticket/{ticket['id']}"):
        response = get(api, path, media_type)
        assert response.status_code == 200
        assert response.headers["content-type"] == f"{media_type}; charset=utf-8"
        assert response.headers["vary"] == "Accept"
        graph = parse(response.text, fmt)
        node = ticket_iri(ticket["id"])
        assert (node, CT.ticketStatus, None) in graph
        assert str(graph.value(node, CT.outpoint)) == ticket["outpoint"]
        assert str(graph.value(node, CT.holderPubkey)) == BUYER
        outputs = set(graph.subjects(PROV.specializationOf, node))
        assert outputs == {output_iri(ticket["id"]), output_iri(ticket["outpoint"])}
        assignment = tx_iri(ticket["outpoint"].split(":")[0])
        assert (assignment, RDF.type, CT.Assignment) in graph
        # The mint's other 299 tickets stay out of this ticket's document.
        assert len(set(graph.subjects(RDF.type, CT.TicketOutput))) == 2


def test_the_ticket_iri_defaults_to_json_ld(api, ticket):
    for accept in (None, "application/json"):
        response = get(api, f"/ticket/{ticket['id']}", accept)
        assert response.headers["content-type"] == "application/ld+json; charset=utf-8"
        assert json.loads(response.text)["@context"].endswith("tickets.jsonld")


def test_rdf_document_validates_against_the_ticket_shapes(api, ticket):
    from campus_tickets_model.shacl import TICKET_SHAPE, TRANSFER_SHAPE, validate

    graph = parse(get(api, f"/ticket/{ticket['id']}", "text/turtle").text, "turtle")
    shapes = (str(TICKET_SHAPE), str(TRANSFER_SHAPE))
    found = [v for v in validate(graph).violations if (v.source_shape or "").startswith(shapes)]
    assert found == []


@pytest.mark.parametrize("path", ["/tickets/{id}", "/ticket/{id}"])
def test_unacceptable_types_are_406(api, ticket, path):
    response = get(api, path.format(id=ticket["id"]), "text/html")
    assert response.status_code == 406
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert body["code"] == "not_acceptable"
    assert "text/turtle" in body["detail"]


def test_unknown_tickets_are_404_in_every_format(api):
    missing = "dd" * 32 + ":0"
    for path in (f"/tickets/{missing}", f"/ticket/{missing}"):
        for accept in (None, "text/turtle"):
            assert get(api, path, accept).status_code == 404


def test_transaction_documents(api, ticket):
    txid = ticket["outpoint"].split(":")[0]
    response = get(api, f"/tx/{txid}", "text/turtle")
    assert response.status_code == 200
    graph = parse(response.text, "turtle")
    activity = tx_iri(txid)
    assert (activity, RDF.type, CT.Assignment) in graph
    assert (activity, CT.txid, Literal(txid)) in graph or str(
        graph.value(activity, CT.txid)
    ) == txid
    assert {output_iri(ticket["id"]), output_iri(ticket["outpoint"])} <= set(graph.subjects())


@pytest.mark.parametrize("txid", ["ff" * 32, "XYZ", "AB" * 32])
def test_unknown_or_malformed_transactions_are_404(api, txid):
    response = get(api, f"/tx/{txid}")
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []
