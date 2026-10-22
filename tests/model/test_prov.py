"""MODEL-06: PROV-O mapping of mint, assignment and transfer."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone

import pytest
from campus_tickets_model.iri import Outpoint, event_iri, key_iri, output_iri, ticket_iri, tx_iri
from campus_tickets_model.prov import (
    PROV,
    current_output,
    mint_graph,
    move_graph,
    output_chain,
    transfer_count,
)
from campus_tickets_model.rdf import CT, SCHEMA, graph_to_jsonld, jsonld_to_graph, parse, serialize
from rdflib import RDF, Literal, URIRef
from rdflib.namespace import XSD

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, ASSIGN, T1, T2 = ("aa" * 32, "bb" * 32, "cc" * 32, "dd" * 32)
ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE, BOB, CAROL = ("02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32)
T0 = datetime(2027, 4, 1, 9, 30, tzinfo=UTC)
TICKET = ticket_iri(f"{MINT}:0")


def history():
    graph = mint_graph(MINT, range(3), organizer=ORG, event=EVENT, at=T0, block_height=1000)
    move_graph(
        "assignment",
        ASSIGN,
        mint_outpoint=f"{MINT}:0",
        spent=f"{MINT}:0",
        vout=0,
        holder_pubkey=ALICE,
        at=T0 + timedelta(hours=1),
        graph=graph,
    )
    move_graph(
        "transfer",
        T1,
        mint_outpoint=f"{MINT}:0",
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=BOB,
        price="200.00",
        graph=graph,
    )
    move_graph(
        "transfer",
        T2,
        mint_outpoint=f"{MINT}:0",
        spent=f"{T1}:0",
        vout=0,
        holder_pubkey=CAROL,
        price="250",
        graph=graph,
    )
    return graph


def test_mint_creates_one_ticket_and_output_per_vout():
    graph = mint_graph(MINT, [0, 1, 2], organizer=ORG, event=EVENT, at=T0, block_height=1000)
    activity = tx_iri(MINT)
    assert (activity, RDF.type, PROV.Activity) in graph
    assert (activity, RDF.type, CT.Mint) in graph
    assert (activity, PROV.wasAssociatedWith, ORG) in graph
    assert graph.value(activity, CT.blockHeight) == Literal(1000, datatype=XSD.integer)
    assert graph.value(activity, PROV.startedAtTime).toPython() == T0
    assert len(set(graph.objects(activity, PROV.generated))) == 3
    for vout in range(3):
        ticket = ticket_iri(f"{MINT}:{vout}")
        output = output_iri(f"{MINT}:{vout}")
        assert (ticket, RDF.type, SCHEMA.Ticket) in graph
        assert (ticket, CT.forEvent, EVENT) in graph
        assert (output, PROV.specializationOf, ticket) in graph
        assert (output, PROV.wasGeneratedBy, activity) in graph
        assert output_chain(graph, ticket) == [Outpoint(MINT, vout)]
        assert transfer_count(graph, ticket) == 0


def test_moves_chain_outputs_with_derivation_and_invalidation():
    graph = history()
    assert output_chain(graph, TICKET) == [
        Outpoint(MINT, 0),
        Outpoint(ASSIGN, 0),
        Outpoint(T1, 0),
        Outpoint(T2, 0),
    ]
    assert current_output(graph, TICKET) == Outpoint(T2, 0)
    for old, tx in ((f"{MINT}:0", ASSIGN), (f"{ASSIGN}:0", T1), (f"{T1}:0", T2)):
        assert (tx_iri(tx), PROV.used, output_iri(old)) in graph
        assert (output_iri(old), PROV.wasInvalidatedBy, tx_iri(tx)) in graph
    assert graph.value(output_iri(f"{T2}:0"), PROV.wasInvalidatedBy) is None
    assert graph.value(output_iri(f"{T2}:0"), PROV.wasDerivedFrom) == output_iri(f"{T1}:0")


def test_assignment_is_not_counted_as_a_transfer():
    graph = history()
    assert (tx_iri(ASSIGN), RDF.type, CT.Assignment) in graph
    assert transfer_count(graph, TICKET) == 2
    assert transfer_count(graph, ticket_iri(f"{MINT}:1")) == 0


def test_holders_are_agents_and_prices_are_decimals():
    graph = history()
    current = output_iri(f"{T2}:0")
    assert graph.value(current, PROV.wasAttributedTo) == key_iri(CAROL)
    assert (key_iri(CAROL), RDF.type, PROV.Agent) in graph
    assert str(graph.value(current, CT.holderPubkey)) == CAROL
    assert graph.value(tx_iri(T1), SCHEMA.price).toPython() == 200
    assert graph.value(tx_iri(ASSIGN), SCHEMA.price) is None


def test_other_tickets_are_untouched():
    graph = history()
    assert current_output(graph, ticket_iri(f"{MINT}:2")) == Outpoint(MINT, 2)
    assert current_output(graph, ticket_iri(f"{'ee' * 32}:0")) is None


def test_round_trips_through_json_ld_and_turtle():
    graph = history()
    record = graph_to_jsonld(graph)
    nodes = {node["id"]: node for node in record["@graph"]}
    activity = nodes[str(tx_iri(T1))]
    assert set(activity["type"]) == {"Activity", "Transfer"}
    assert activity["used"] == str(output_iri(f"{ASSIGN}:0"))
    assert nodes[str(output_iri(f"{T1}:0"))]["specializationOf"] == str(TICKET)
    for again in (jsonld_to_graph(record), parse(serialize(graph, "turtle"), "turtle")):
        assert output_chain(again, TICKET) == output_chain(graph, TICKET)
        assert transfer_count(again, TICKET) == 2


def test_times_keep_their_instant():
    plus3 = datetime(2027, 4, 1, 12, 30, tzinfo=timezone(timedelta(hours=3)))
    graph = mint_graph(MINT, [0], organizer=ORG, event=EVENT, at=plus3)
    assert graph.value(tx_iri(MINT), PROV.endedAtTime).toPython() == T0


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"vouts": []}, "non-empty"),
        ({"vouts": [0, 0]}, "unique"),
        ({"at": datetime(2027, 4, 1)}, "timezone"),
        ({"block_height": -1}, "block_height"),
        ({"vouts": [2**32]}, "vout"),
    ],
)
def test_mint_rejects_bad_input(kwargs, match):
    args = {"vouts": [0], "organizer": ORG, "event": EVENT, **kwargs}
    with pytest.raises(ValueError, match=match):
        mint_graph(MINT, **args)


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"kind": "gift"}, "kind"),
        ({"spent": f"{T1}:0"}, "own output"),
        ({"holder_pubkey": "04" + "11" * 32}, "pubkey"),
        ({"price": "-1"}, "price"),
        ({"price": "NaN"}, "price"),
        ({"mint_outpoint": "nope"}, "outpoint"),
    ],
)
def test_move_rejects_bad_input(kwargs, match):
    args = {
        "kind": "transfer",
        "mint_outpoint": f"{MINT}:0",
        "spent": f"{ASSIGN}:0",
        "vout": 0,
        "holder_pubkey": BOB,
        **kwargs,
    }
    kind = args.pop("kind")
    with pytest.raises(ValueError, match=match):
        move_graph(kind, T1, **args)


def test_forked_history_is_detected():
    graph = history()
    # A second transaction claiming to spend the same output (double spend in the record).
    move_graph(
        "transfer",
        "ef" * 32,
        mint_outpoint=f"{MINT}:0",
        spent=f"{T1}:0",
        vout=1,
        holder_pubkey=ALICE,
        graph=graph,
    )
    with pytest.raises(ValueError, match="forks"):
        output_chain(graph, TICKET)
