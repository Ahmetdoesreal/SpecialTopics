"""MODEL-07: IRI documents, Accept negotiation and serialization."""

from __future__ import annotations

import json
from datetime import UTC, datetime

import pytest
from campus_tickets_model.documents import (
    JSON_LD,
    N_TRIPLES,
    TURTLE,
    NotAcceptable,
    describe,
    document_for,
    is_empty,
    media_type_for,
    negotiate,
    parse_accept,
    render,
    respond,
)
from campus_tickets_model.iri import event_iri, output_iri, ticket_iri, tx_iri
from campus_tickets_model.jsonld import load_example
from campus_tickets_model.prov import PROV, mint_graph, move_graph
from campus_tickets_model.rdf import CT, jsonld_to_graph, parse
from rdflib import RDF, BNode, Graph, Literal, URIRef

MINT, ASSIGN, T1 = "aa" * 32, "bb" * 32, "cc" * 32
EVENT = event_iri("spring-fest-2027")
ORG = URIRef("https://campus-tickets.example/org/music-club")
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
TICKET = ticket_iri(f"{MINT}:0")
AT = datetime(2027, 5, 14, 10, tzinfo=UTC)


def triples(graph: Graph) -> set:
    # Turtle writes 200 as the short decimal 200.0: same value, other lexical form.
    return {(s, p, o.toPython() if isinstance(o, Literal) else o) for s, p, o in graph}


@pytest.fixture
def store() -> Graph:
    graph = jsonld_to_graph(load_example("event-spring-fest-2027"))
    mint_graph(MINT, range(3), organizer=ORG, event=EVENT, at=AT, graph=graph)
    move_graph(
        "assignment",
        ASSIGN,
        mint_outpoint=f"{MINT}:0",
        spent=f"{MINT}:0",
        vout=0,
        holder_pubkey=ALICE,
        at=AT,
        graph=graph,
    )
    move_graph(
        "transfer",
        T1,
        mint_outpoint=f"{MINT}:0",
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=BOB,
        at=AT,
        price="200",
        graph=graph,
    )
    checkin = URIRef(f"https://campus-tickets.example/checkin/{MINT}:0")
    graph.add((checkin, RDF.type, CT.CheckIn))
    graph.add((checkin, CT.ticket, TICKET))
    graph.add((checkin, PROV.used, output_iri(f"{T1}:0")))
    return graph


# --- negotiate ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("accept", "expected"),
    [
        (None, JSON_LD),
        ("", JSON_LD),
        ("*/*", JSON_LD),
        ("text/turtle", TURTLE),
        ("application/n-triples", N_TRIPLES),
        ("application/json", JSON_LD),
        ('application/ld+json;profile="http://www.w3.org/ns/json-ld#compacted"', JSON_LD),
        ("text/html,application/xhtml+xml,*/*;q=0.8", JSON_LD),
        ("text/turtle;q=0.9, application/ld+json;q=0.5", TURTLE),
        ("application/ld+json;q=0.5, text/turtle;q=0.9", TURTLE),
        ("text/*", TURTLE),
        ("text/*;q=0.1, text/turtle", TURTLE),
        ("text/turtle;q=0, */*", JSON_LD),
        ("TEXT/Turtle", TURTLE),
        ("application/n-triples, text/turtle", TURTLE),  # equal q: server order decides
    ],
)
def test_negotiate(accept, expected):
    assert negotiate(accept) == expected


@pytest.mark.parametrize("accept", ["text/html", "image/png, text/plain", "text/turtle;q=0"])
def test_not_acceptable(accept):
    with pytest.raises(NotAcceptable) as caught:
        negotiate(accept)
    assert caught.value.offered == (JSON_LD, TURTLE, N_TRIPLES)


def test_parse_accept_skips_malformed_entries():
    ranges = parse_accept(
        "text, */turtle, text/turtle;q=abc, text/turtle;q=2, application/ld+json;q=0.3"
    )
    assert [(r.type, r.subtype, r.q) for r in ranges] == [("application", "ld+json", 0.3)]


def test_offer_order_is_configurable():
    assert negotiate("*/*", offered=(TURTLE, JSON_LD)) == TURTLE


def test_media_type_for_format():
    assert [media_type_for(f) for f in ("json-ld", "turtle", "nt")] == [JSON_LD, TURTLE, N_TRIPLES]
    with pytest.raises(ValueError):
        media_type_for("rdfxml")


# --- render ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("media_type", "fmt"), [(JSON_LD, "json-ld"), (TURTLE, "turtle"), (N_TRIPLES, "nt")]
)
def test_render_round_trips(store, media_type, fmt):
    document = document_for(store, TICKET)
    representation = render(document, media_type)
    assert representation.media_type == media_type
    assert representation.headers == {
        "Content-Type": f"{media_type}; charset=utf-8",
        "Vary": "Accept",
    }
    assert triples(parse(representation.body, fmt)) == triples(document)


def test_render_is_deterministic(store):
    assert (
        render(document_for(store, TICKET), N_TRIPLES).body
        == render(document_for(store, TICKET), N_TRIPLES).body
    )


def test_json_alias_is_served_as_json_ld(store):
    representation = respond(document_for(store, EVENT), "application/json")
    assert representation.media_type == JSON_LD
    assert json.loads(representation.body)["@context"].endswith("tickets.jsonld")


def test_render_refuses_other_types(store):
    with pytest.raises(NotAcceptable):
        render(document_for(store, EVENT), "text/html")


# --- document_for ------------------------------------------------------------------------


def test_event_document_has_offer_venue_and_organizer(store):
    document = document_for(store, EVENT)
    subjects = set(document.subjects())
    assert {EVENT, URIRef(f"{EVENT}/offer"), ORG} <= subjects
    assert URIRef("https://campus-tickets.example/place/main-amphitheatre") in subjects
    assert TICKET not in subjects  # tickets are their own documents


def test_ticket_document_is_its_history(store):
    document = document_for(store, TICKET)
    outputs = {output_iri(f"{MINT}:0"), output_iri(f"{ASSIGN}:0"), output_iri(f"{T1}:0")}
    moves = {tx_iri(MINT), tx_iri(ASSIGN), tx_iri(T1)}
    checkin = URIRef(f"https://campus-tickets.example/checkin/{MINT}:0")
    assert outputs | moves | {TICKET, checkin} <= set(document.subjects())
    # The other tickets of the same mint stay out, also from the mint's prov:generated.
    others = {output_iri(f"{MINT}:1"), output_iri(f"{MINT}:2"), ticket_iri(f"{MINT}:1")}
    assert not others & (set(document.subjects()) | set(document.objects()))
    assert (tx_iri(T1), URIRef("https://schema.org/price"), None) in document


def test_output_document_has_its_creating_and_spending_moves(store):
    document = document_for(store, output_iri(f"{ASSIGN}:0"))
    assert {output_iri(f"{ASSIGN}:0"), tx_iri(ASSIGN), tx_iri(T1)} <= set(document.subjects())


def test_tx_document_has_its_outputs(store):
    document = document_for(store, tx_iri(T1))
    assert {tx_iri(T1), output_iri(f"{ASSIGN}:0"), output_iri(f"{T1}:0")} <= set(
        document.subjects()
    )


def test_unknown_iri_gives_an_empty_document(store):
    document = document_for(store, ticket_iri(f"{'dd' * 32}:0"))
    assert is_empty(document)


def test_non_project_iris_are_rejected(store):
    with pytest.raises(ValueError):
        document_for(store, "https://example.org/ticket/x")
    with pytest.raises(ValueError):
        document_for(store, f"https://campus-tickets.example/ticket/{'AA' * 32}:0")


def test_describe_follows_blank_nodes():
    graph = Graph()
    node, inner, deeper = URIRef("https://campus-tickets.example/tx/x"), BNode(), BNode()
    graph.add((node, CT.note, inner))
    graph.add((inner, CT.note, deeper))
    graph.add((deeper, CT.note, Literal("leaf")))
    graph.add((URIRef("https://campus-tickets.example/tx/y"), CT.note, Literal("other")))
    assert len(describe(graph, node)) == 3
