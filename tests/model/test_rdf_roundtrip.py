"""MODEL-02: RDFLib serialization helpers round-trip every sample record."""

from __future__ import annotations

import json
import urllib.request
from datetime import datetime
from decimal import Decimal

import pytest
from campus_tickets_model import (
    CONTEXT_URL,
    FORMATS,
    MEDIA_TYPES,
    RemoteContextError,
    example_names,
    graph_to_jsonld,
    jsonld_to_graph,
    load_example,
    parse,
    serialize,
)
from campus_tickets_model.rdf import CT, SCHEMA, new_graph
from rdflib import RDF, BNode, Literal, URIRef
from rdflib.compare import isomorphic

# rdflib 7.6.0's own JSON-LD parser uses its deprecated ConjunctiveGraph internally.
pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

EVENT = URIRef("https://campus-tickets.example/event/spring-fest-2027")
OFFER = URIRef("https://campus-tickets.example/event/spring-fest-2027/offer")


def all_examples_graph():
    graph = new_graph()
    for name in example_names():
        jsonld_to_graph(load_example(name), graph)
    return graph


CASES = {name: (lambda name=name: jsonld_to_graph(load_example(name))) for name in example_names()}
CASES["all-examples"] = all_examples_graph


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("network access attempted")

    monkeypatch.setattr(urllib.request, "urlopen", refuse)


@pytest.mark.parametrize("case", sorted(CASES))
@pytest.mark.parametrize("fmt", FORMATS)
def test_serialize_then_parse_is_isomorphic(case, fmt):
    graph = CASES[case]()
    assert len(graph) > 0
    assert isomorphic(graph, parse(serialize(graph, fmt), fmt))


@pytest.mark.parametrize("case", sorted(CASES))
@pytest.mark.parametrize("fmt", FORMATS)
def test_serialization_is_deterministic_and_idempotent(case, fmt):
    first = serialize(CASES[case](), fmt)
    assert serialize(CASES[case](), fmt) == first
    assert serialize(parse(first, fmt), fmt) == first


@pytest.mark.parametrize("name", example_names())
def test_jsonld_roundtrip_keeps_shared_context_and_native_integers(name):
    compacted = graph_to_jsonld(jsonld_to_graph(load_example(name)))
    assert compacted["@context"] == CONTEXT_URL
    nodes = compacted.get("@graph", [compacted])
    for node in nodes:
        for key in ("maximumAttendeeCapacity", "maxTransfers", "transferCount", "lockHeight"):
            if key in node:
                assert isinstance(node[key], int)
    assert isomorphic(jsonld_to_graph(compacted), jsonld_to_graph(load_example(name)))


def test_typed_literals_become_python_values():
    graph = jsonld_to_graph(load_example("event-spring-fest-2027"))
    assert graph.value(EVENT, RDF.type) == SCHEMA.MusicEvent
    assert isinstance(graph.value(EVENT, SCHEMA.startDate).toPython(), datetime)
    assert graph.value(EVENT, SCHEMA.maximumAttendeeCapacity).toPython() == 300
    assert graph.value(OFFER, SCHEMA.price).toPython() == Decimal("250.00")
    assert graph.value(OFFER, CT.resaleCap).toPython() == Decimal("250.00")
    assert graph.value(EVENT, SCHEMA.eventStatus) == SCHEMA.EventScheduled
    assert graph.value(OFFER, SCHEMA.availability) == SCHEMA.InStock


def test_ticket_links_to_event_and_keeps_chain_fields():
    graph = jsonld_to_graph(load_example("ticket-used"))
    (ticket,) = graph.subjects(RDF.type, SCHEMA.Ticket)
    assert graph.value(ticket, CT.forEvent) == EVENT
    assert str(ticket).endswith(str(graph.value(ticket, CT.mintOutpoint)))
    assert graph.value(ticket, CT.transferCount).toPython() == 1
    assert str(graph.value(ticket, CT.holderPubkey)).startswith(("02", "03"))


def test_turtle_uses_project_prefixes_only():
    text = serialize(all_examples_graph(), "turtle")
    prefixes = {line.split()[1] for line in text.splitlines() if line.startswith("@prefix")}
    assert prefixes == {"ct:", "schema:", "xsd:"}


def test_nt_output_is_sorted():
    lines = serialize(all_examples_graph(), "nt").splitlines()
    assert lines == sorted(lines)


def test_empty_graph_serializes_to_empty_jsonld_graph():
    assert graph_to_jsonld(new_graph()) == {"@context": CONTEXT_URL, "@graph": []}


@pytest.mark.parametrize(
    "document",
    [
        {"@context": "https://evil.example/context.jsonld", "name": "x"},
        {"@context": [CONTEXT_URL, "https://evil.example/extra.jsonld"], "name": "x"},
        {
            "@context": CONTEXT_URL,
            "id": "https://campus-tickets.example/event/x",
            "location": {"@context": "https://evil.example/nested.jsonld", "name": "y"},
        },
    ],
    ids=["top-level", "in-context-list", "nested-node"],
)
def test_foreign_remote_contexts_are_rejected(document):
    with pytest.raises(RemoteContextError):
        jsonld_to_graph(document)


@pytest.mark.parametrize(
    "context",
    [
        {"@import": None},
        {"location": {"@id": str(SCHEMA.location), "@context": {"@import": None}}},
    ],
    ids=["inline-context", "scoped-context"],
)
def test_context_import_directives_are_rejected(context):
    with pytest.raises(RemoteContextError, match="context imports"):
        jsonld_to_graph({"@context": context})


def test_scoped_shared_context_is_resolved_offline():
    document = {
        "@id": str(EVENT),
        "@context": {
            "location": {"@id": str(SCHEMA.location), "@context": CONTEXT_URL},
        },
        "location": {"name": "Campus hall"},
    }
    graph = jsonld_to_graph(document)
    location = graph.value(EVENT, SCHEMA.location)
    assert location is not None
    assert graph.value(location, SCHEMA.name) == Literal("Campus hall")


@pytest.mark.parametrize("fmt", FORMATS)
def test_equivalent_blank_node_graphs_have_stable_output(fmt):
    graphs = []
    for label in ("first-location", "second-location"):
        graph = new_graph()
        location = BNode(label)
        graph.add((EVENT, SCHEMA.location, location))
        graph.add((location, SCHEMA.name, Literal("Campus hall")))
        graphs.append(graph)

    first, second = graphs
    output = serialize(first, fmt)
    assert output == serialize(second, fmt)
    assert isomorphic(first, parse(output, fmt))


def test_jsonld_roundtrip_preserves_a_blank_node_cycle():
    graph = new_graph()
    first, second = BNode(), BNode()
    graph.add((first, SCHEMA.location, second))
    graph.add((second, SCHEMA.location, first))
    assert isomorphic(graph, parse(serialize(graph, "json-ld"), "json-ld"))


def test_input_document_is_not_mutated():
    document = load_example("ticket-assigned")
    before = json.dumps(document, sort_keys=True)
    jsonld_to_graph(document)
    assert json.dumps(document, sort_keys=True) == before


def test_unknown_format_is_rejected():
    with pytest.raises(ValueError, match="unsupported format"):
        serialize(new_graph(), "rdf/xml")
    with pytest.raises(ValueError, match="unsupported format"):
        parse("", "rdf/xml")


def test_media_types_map_to_supported_formats():
    assert set(MEDIA_TYPES.values()) == set(FORMATS)
