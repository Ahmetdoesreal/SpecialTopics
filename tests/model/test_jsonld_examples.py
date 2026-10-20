"""MODEL-01: sample records use only context terms and agree with contracts/."""

from __future__ import annotations

import json
import re
from datetime import datetime
from decimal import Decimal
from pathlib import Path

import pytest
import yaml
from campus_tickets_model import CONTEXT_URL, example_names, load_context, load_example
from campus_tickets_model.jsonld import BASE_IRI

REPO = Path(__file__).resolve().parents[2]
CONTEXT = load_context()["@context"]
OPENAPI = yaml.safe_load((REPO / "contracts/openapi.yaml").read_text(encoding="utf-8"))
PARAMS = json.loads((REPO / "contracts/bitcoin-params.json").read_text(encoding="utf-8"))
SCHEMAS = OPENAPI["components"]["schemas"]
OUTPOINT = re.compile(SCHEMAS["Outpoint"]["pattern"])
PUBKEY = re.compile(SCHEMAS["PubKey"]["pattern"])

EXAMPLES = {name: load_example(name) for name in example_names()}
EVENTS = {d["id"]: d for d in EXAMPLES.values() if d["type"] == "MusicEvent"}
TICKETS = {n: d for n, d in EXAMPLES.items() if d["type"] == "Ticket"}


def nodes(value):
    """Yield every node object in a record, including nested ones."""
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from nodes(child)
    elif isinstance(value, list):
        for child in value:
            yield from nodes(child)


def parse_datetime(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    assert parsed.tzinfo is not None, f"{value} has no timezone"
    return parsed


def test_examples_cover_event_and_ticket_states():
    assert len(EVENTS) == 1
    assert {t["ticketStatus"] for t in TICKETS.values()} == {"unassigned", "assigned", "used"}


def test_unknown_example_raises():
    with pytest.raises(KeyError):
        load_example("does-not-exist")


@pytest.mark.parametrize("name", sorted(EXAMPLES))
class TestEveryRecord:
    def test_references_the_shared_context(self, name):
        assert EXAMPLES[name]["@context"] == CONTEXT_URL

    def test_uses_only_defined_terms(self, name):
        # Undefined terms would be silently dropped during JSON-LD expansion.
        for node in nodes(EXAMPLES[name]):
            for key in node:
                assert key == "@context" or key in CONTEXT, f"undefined term {key!r}"

    def test_types_and_vocab_values_are_defined_terms(self, name):
        for node in nodes(EXAMPLES[name]):
            assert node["type"] in CONTEXT
            for key, value in node.items():
                definition = CONTEXT.get(key)
                if isinstance(definition, dict) and definition.get("@type") == "@vocab":
                    assert value in CONTEXT, f"{key}={value!r} is not a defined term"

    def test_node_ids_live_under_the_base_iri(self, name):
        for node in nodes(EXAMPLES[name]):
            assert node["id"].startswith(BASE_IRI)

    def test_typed_literals_are_well_formed(self, name):
        for node in nodes(EXAMPLES[name]):
            for key, value in node.items():
                definition = CONTEXT.get(key)
                datatype = definition.get("@type") if isinstance(definition, dict) else None
                if datatype == "xsd:dateTime":
                    parse_datetime(value)
                elif datatype == "xsd:decimal":
                    assert isinstance(value, str) and Decimal(value) >= 0
                elif datatype == "xsd:integer":
                    assert isinstance(value, int) and value >= 0


def test_event_schedule_and_capacity():
    (event,) = EVENTS.values()
    assert parse_datetime(event["endDate"]) > parse_datetime(event["startDate"])
    assert 1 <= event["maximumAttendeeCapacity"] <= 300


def test_offer_respects_resale_rules():
    (event,) = EVENTS.values()
    offer = event["offers"]
    assert offer["type"] == "Offer"
    assert Decimal(offer["resaleCap"]) <= Decimal(offer["price"])
    assert re.fullmatch(r"[A-Z]{3}", offer["priceCurrency"])
    assert offer["maxTransfers"] == PARAMS["resale"]["max_transfers"]


@pytest.mark.parametrize("name", sorted(TICKETS))
class TestTickets:
    def test_iri_is_derived_from_mint_outpoint(self, name):
        ticket = TICKETS[name]
        assert OUTPOINT.fullmatch(ticket["mintOutpoint"])
        assert OUTPOINT.fullmatch(ticket["outpoint"])
        assert ticket["id"] == f"{BASE_IRI}ticket/{ticket['mintOutpoint']}"
        assert ticket["ticketNumber"] == ticket["mintOutpoint"].rsplit(":", 1)[1]

    def test_status_matches_api_contract(self, name):
        assert TICKETS[name]["ticketStatus"] in SCHEMAS["Ticket"]["properties"]["status"]["enum"]

    def test_belongs_to_an_example_event_issued_by_its_organizer(self, name):
        ticket = TICKETS[name]
        event = EVENTS[ticket["forEvent"]]
        assert ticket["issuedBy"] == event["organizer"]["id"]
        assert Decimal(ticket["totalPrice"]) <= Decimal(event["offers"]["price"])
        assert ticket["priceCurrency"] == event["offers"]["priceCurrency"]

    def test_holder_key_presence_follows_status(self, name):
        ticket = TICKETS[name]
        if ticket["ticketStatus"] == "unassigned":
            assert "holderPubkey" not in ticket
            assert ticket["outpoint"] == ticket["mintOutpoint"]
        else:
            assert PUBKEY.fullmatch(ticket["holderPubkey"])
            assert ticket["lockHeight"] > 0

    def test_transfer_count_within_limit(self, name):
        assert 0 <= TICKETS[name]["transferCount"] <= PARAMS["resale"]["max_transfers"]
