"""DATA-01: TicketStore writes and reads JSON-LD records in Oxigraph."""

from __future__ import annotations

import copy
import urllib.request

import pytest
from campus_tickets_data import TicketStore
from campus_tickets_model import (
    CONTEXT_URL,
    RemoteContextError,
    example_names,
    jsonld_to_graph,
    load_example,
)
from rdflib import Literal

# rdflib 7.6.0's own JSON-LD parser uses its deprecated ConjunctiveGraph internally.
pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

SCHEMA = "https://schema.org/"
EVENT_IRI = "https://campus-tickets.example/event/spring-fest-2027"


def by_value(graph):
    """Triples with literals compared by value: Oxigraph canonicalizes lexical forms."""
    return {
        (s, p, (o.datatype, o.toPython()) if isinstance(o, Literal) else o) for s, p, o in graph
    }


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("network access attempted")

    monkeypatch.setattr(urllib.request, "urlopen", refuse)


@pytest.fixture
def store():
    store = TicketStore()
    for name in example_names():
        store.put(load_example(name))
    return store


@pytest.mark.parametrize("name", example_names())
def test_put_then_get_preserves_every_triple_by_value(name):
    store = TicketStore()
    document = load_example(name)
    iri = store.put(document)
    assert iri == document["id"]
    assert by_value(store.get_graph(iri)) == by_value(jsonld_to_graph(document))
    assert by_value(jsonld_to_graph(store.get(iri))) == by_value(jsonld_to_graph(document))


def test_get_returns_compacted_jsonld_with_shared_context(store):
    record = store.get(EVENT_IRI)
    assert record["@context"] == CONTEXT_URL
    offer = next(node for node in record["@graph"] if node["type"] == "Offer")
    assert offer["maxTransfers"] == 3
    assert float(offer["price"]) == 250.0


def test_records_and_type_filter(store):
    assert len(store) == len(example_names()) == 4
    assert store.records() == sorted(load_example(n)["id"] for n in example_names())
    assert store.records(f"{SCHEMA}MusicEvent") == [EVENT_IRI]
    tickets = store.records(f"{SCHEMA}Ticket")
    assert len(tickets) == 3 and all("/ticket/" in iri for iri in tickets)
    assert list(store) == store.records()


def test_nested_nodes_do_not_become_records(store):
    # Place, Organization and Offer live inside the event's graph only.
    assert store.records(f"{SCHEMA}Place") == []
    assert store.records(f"{SCHEMA}Offer") == []


def test_put_replaces_previous_version_atomically(store):
    ticket = load_example("ticket-assigned")
    updated = copy.deepcopy(ticket)
    updated["ticketStatus"] = "used"
    updated["transferCount"] = 1
    store.put(updated)
    record = store.get(ticket["id"])
    assert record["ticketStatus"] == "used"
    assert record["transferCount"] == 1
    assert len(store) == 4
    statuses = store.oxigraph.query(
        "SELECT ?s WHERE { GRAPH ?g { ?t <https://campus-tickets.example/ns#ticketStatus> ?s } "
        f"FILTER(?g = <{ticket['id']}>) }}"
    )
    assert [row["s"].value for row in statuses] == ["used"]


def test_delete_removes_only_that_record(store):
    target = load_example("ticket-used")["id"]
    assert store.delete(target) is True
    assert target not in store
    assert store.get(target) is None
    assert store.delete(target) is False
    assert len(store) == 3
    assert EVENT_IRI in store


def test_missing_records_read_as_none(store):
    missing = "https://campus-tickets.example/ticket/none"
    assert missing not in store
    assert store.get(missing) is None
    assert store.get_graph(missing) is None


def test_sparql_counts_tickets_per_event_across_graphs(store):
    rows = store.oxigraph.query(
        "SELECT ?event (COUNT(?t) AS ?n) WHERE { GRAPH ?g { "
        "?t a <https://schema.org/Ticket> ; <https://campus-tickets.example/ns#forEvent> ?event "
        "} } GROUP BY ?event"
    )
    assert [(row["event"].value, int(row["n"].value)) for row in rows] == [(EVENT_IRI, 3)]


def test_on_disk_store_survives_reopen(tmp_path):
    path = tmp_path / "oxigraph"
    first = TicketStore(path)
    iri = first.put(load_example("ticket-used"))
    first.flush()
    del first
    reopened = TicketStore(path)
    assert reopened.records() == [iri]
    assert reopened.get(iri)["ticketStatus"] == "used"


@pytest.mark.parametrize(
    "bad_id",
    [
        None,
        "relative/ticket",
        "urn:ticket:1",
        "https://campus-tickets.example/t> } ; DROP ALL ; INSERT DATA { <x",
        "https://campus-tickets.example/a b",
    ],
)
def test_put_rejects_ids_that_are_not_safe_http_iris(store, bad_id):
    document = load_example("ticket-unassigned")
    document["id"] = bad_id
    with pytest.raises(ValueError):
        store.put(document)
    assert len(store) == 4


def test_lookups_with_unsafe_iris_are_rejected_not_injected(store):
    injected = EVENT_IRI + "> } ; DROP ALL ; #"
    assert injected not in store
    with pytest.raises(ValueError):
        store.get(injected)
    with pytest.raises(ValueError):
        store.records(injected)
    assert len(store) == 4


def test_record_must_describe_its_own_id(store):
    document = {"@context": CONTEXT_URL, "id": "https://campus-tickets.example/x"}
    with pytest.raises(ValueError, match="no triples"):
        store.put(document)


def test_foreign_remote_context_is_rejected_before_writing(store):
    document = load_example("ticket-used")
    document["@context"] = "https://evil.example/context.jsonld"
    with pytest.raises(RemoteContextError):
        store.put(document)
    assert len(store) == 4
