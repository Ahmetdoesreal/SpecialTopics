"""MODEL-01: the packaged JSON-LD context is well-formed and maps to schema.org."""

from __future__ import annotations

import pytest
from campus_tickets_model import load_context

CONTEXT = load_context()["@context"]
PREFIXES = {
    "schema": "https://schema.org/",
    "ct": "https://campus-tickets.example/ns#",
    "xsd": "http://www.w3.org/2001/XMLSchema#",
    "prov": "http://www.w3.org/ns/prov#",
}
KEYWORD_ALIASES = {"id": "@id", "type": "@type"}


def term_iri(definition: str | dict) -> str:
    return definition if isinstance(definition, str) else definition["@id"]


def test_context_is_protected_json_ld_1_1():
    assert CONTEXT["@version"] == 1.1
    assert CONTEXT["@protected"] is True


def test_prefixes_and_keyword_aliases():
    for prefix, iri in PREFIXES.items():
        assert CONTEXT[prefix] == iri
    for alias, keyword in KEYWORD_ALIASES.items():
        assert CONTEXT[alias] == keyword


@pytest.mark.parametrize("term", ["MusicEvent", "Offer", "Ticket"])
def test_core_types_map_to_schema_org(term):
    assert CONTEXT[term] == f"schema:{term}"


def test_every_term_uses_a_known_prefix():
    skip = {"@version", "@protected", *PREFIXES, *KEYWORD_ALIASES}
    for term, definition in CONTEXT.items():
        if term in skip:
            continue
        prefix = term_iri(definition).split(":", 1)[0]
        assert prefix in {"schema", "ct", "prov"}, f"{term} maps outside schema:/ct:/prov:"


def test_project_specific_terms_live_in_ct_namespace():
    ct_terms = {
        term
        for term, definition in CONTEXT.items()
        if isinstance(definition, str | dict) and term_iri(definition).startswith("ct:")
    }
    assert ct_terms == {
        "forEvent",
        "resaleCap",
        "maxTransfers",
        "ticketStatus",
        "mintOutpoint",
        "outpoint",
        "holderPubkey",
        "transferCount",
        "lockHeight",
        "TicketOutput",
        "Mint",
        "Assignment",
        "Transfer",
        "txid",
        "blockHeight",
    }


def test_provenance_terms_map_to_prov_o():
    # MODEL-06: tickets' on-chain history is recorded with W3C PROV-O.
    for term in ("Entity", "Activity", "Agent"):
        assert CONTEXT[term] == f"prov:{term}"
    for term in (
        "used",
        "generated",
        "wasGeneratedBy",
        "wasDerivedFrom",
        "wasInvalidatedBy",
        "specializationOf",
        "wasAssociatedWith",
        "wasAttributedTo",
    ):
        assert CONTEXT[term] == {"@id": f"prov:{term}", "@type": "@id"}


@pytest.mark.parametrize(
    ("term", "datatype"),
    [
        ("startDate", "xsd:dateTime"),
        ("endDate", "xsd:dateTime"),
        ("price", "xsd:decimal"),
        ("resaleCap", "xsd:decimal"),
        ("maximumAttendeeCapacity", "xsd:integer"),
        ("transferCount", "xsd:integer"),
        ("startedAtTime", "xsd:dateTime"),
        ("blockHeight", "xsd:integer"),
    ],
)
def test_literal_terms_are_typed(term, datatype):
    assert CONTEXT[term]["@type"] == datatype
