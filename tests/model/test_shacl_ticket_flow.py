"""MODEL-04: TicketShape, TransferShape and CheckInShape, incl. their SPARQL constraints.

The graphs are built the way the store holds them: the event record (JSON-LD),
PROV-O mint and move graphs (prov.py) and a check-in like DATA-07 writes.
"""

from __future__ import annotations

import copy
from datetime import UTC, datetime
from decimal import Decimal

import pytest
from campus_tickets_model.iri import event_iri, key_iri, output_iri, ticket_iri, tx_iri
from campus_tickets_model.jsonld import load_example
from campus_tickets_model.prov import PROV, mint_graph, move_graph
from campus_tickets_model.rdf import CT, jsonld_to_graph, new_graph
from campus_tickets_model.shacl import (
    CHECK_IN_SHAPE,
    SHAPE_FILES,
    TICKET_SHAPE,
    TRANSFER_SHAPE,
    validate,
)
from rdflib import RDF, Graph, Literal, URIRef
from rdflib.namespace import XSD

pytestmark = [
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
    pytest.mark.filterwarnings("ignore:NotImplemented should not be used:DeprecationWarning"),
]

MINT, ASSIGN = "aa" * 32, "bb" * 32
T1, T2, T3, T4 = "c1" * 32, "c2" * 32, "c3" * 32, "c4" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE, BOB, CAROL = "02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32
TICKET = f"{MINT}:0"


def at(hour: int, minute: int = 0) -> datetime:
    return datetime(2027, 5, 14, hour, minute, tzinfo=UTC)


def event_graph() -> Graph:
    return jsonld_to_graph(load_example("event-spring-fest-2027"))  # 18:00-23:00Z, cap 250


def history(*transfers: tuple[str, str, str, str | None]) -> Graph:
    """Event + mint + assignment to Alice + the given (txid, spent, holder, price) transfers."""
    graph = event_graph()
    mint_graph(MINT, range(2), organizer=ORG, event=EVENT, at=at(9), graph=graph)
    move_graph(
        "assignment",
        ASSIGN,
        mint_outpoint=TICKET,
        spent=TICKET,
        vout=0,
        holder_pubkey=ALICE,
        at=at(10),
        graph=graph,
    )
    for hour, (txid, spent, holder, price) in enumerate(transfers, start=11):
        move_graph(
            "transfer",
            txid,
            mint_outpoint=TICKET,
            spent=spent,
            vout=0,
            holder_pubkey=holder,
            at=at(hour),
            price=price,
            graph=graph,
        )
    return graph


def check_in(graph: Graph, output: str, holder: str, when: datetime, *, iri=None) -> URIRef:
    activity = iri or URIRef(f"https://campus-tickets.example/checkin/{TICKET}")
    graph.add((activity, RDF.type, PROV.Activity))
    graph.add((activity, RDF.type, CT.CheckIn))
    graph.add((activity, PROV.used, output_iri(output)))
    graph.add((activity, CT.ticket, ticket_iri(TICKET)))
    graph.add((activity, CT.forEvent, EVENT))
    graph.add((activity, PROV.wasAssociatedWith, key_iri(holder)))
    graph.add((activity, CT.holderPubkey, Literal(holder)))
    graph.add((activity, CT.gateId, Literal("north-1")))
    graph.add((activity, PROV.endedAtTime, Literal(when.isoformat(), datatype=XSD.dateTime)))
    return activity


def messages(graph: Graph, shape: URIRef | None = None) -> set[str]:
    found = set()
    for v in validate(graph).violations:
        if shape is None or (v.source_shape or "").startswith(str(shape)):
            found.add(v.message)
    return found


def test_the_new_shape_files_ship_with_the_package():
    assert {"ticket.ttl", "transfer.ttl", "checkin.ttl", "prefixes.ttl"} <= set(SHAPE_FILES)


def test_a_full_valid_history_conforms():
    graph = history(
        (T1, f"{ASSIGN}:0", BOB, "200.00"),
        (T2, f"{T1}:0", CAROL, "250"),
        (T3, f"{T2}:0", ALICE, None),
    )
    check_in(graph, f"{T3}:0", ALICE, at(19))
    result = validate(graph)
    assert result.conforms, result.violations


# --- TicketShape --------------------------------------------------------------------


@pytest.fixture
def record() -> dict:
    return copy.deepcopy(load_example("ticket-assigned"))


def ticket_messages(record) -> set[str]:
    return messages(jsonld_to_graph(record), TICKET_SHAPE)


@pytest.mark.parametrize("name", ["ticket-unassigned", "ticket-assigned", "ticket-used"])
def test_example_tickets_conform(name):
    assert validate(load_example(name)).conforms


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"ticketStatus": "lost"}, "ticketStatus must be unassigned, assigned, used or void."),
        ({"holderPubkey": "04" + "11" * 32}, "holderPubkey must be one compressed"),
        ({"transferCount": 4}, "transferCount must be an integer between 0 and 3."),
        ({"lockHeight": 500_000_000}, "lockHeight must be a block height"),
        ({"outpoint": "AA" * 32 + ":0"}, "A ticket's current outpoint must be txid:vout"),
        ({"ticketNumber": "300a"}, "ticketNumber must be the mint vout"),
        ({"totalPrice": "-1"}, "totalPrice must be one non-negative decimal."),
    ],
)
def test_ticket_field_rules(record, change, message):
    record.update(change)
    assert any(m.startswith(message) for m in ticket_messages(record)), ticket_messages(record)


def test_ticket_needs_its_event_and_mint_outpoint(record):
    del record["forEvent"], record["mintOutpoint"]
    assert {
        "A ticket belongs to exactly one event (an IRI).",
        "A ticket needs exactly one mintOutpoint (txid:vout, lower-case hex).",
    } <= ticket_messages(record)


def test_ticket_iri_must_follow_the_mint_outpoint(record):
    record["id"] = "https://campus-tickets.example/ticket/" + "bb" * 32 + ":0"
    assert "A ticket's IRI must be /ticket/{mintOutpoint}." in ticket_messages(record)


@pytest.mark.parametrize("status", ["assigned", "used"])
def test_assigned_and_used_tickets_need_a_holder(record, status):
    record["ticketStatus"] = status
    del record["holderPubkey"]
    assert "An assigned or used ticket needs a holderPubkey and a lockHeight." in ticket_messages(
        record
    )


def test_unassigned_tickets_have_no_holder_and_no_moves():
    record = copy.deepcopy(load_example("ticket-unassigned"))
    assert ticket_messages(record) == set()
    record.update(holderPubkey=ALICE, outpoint="bb" * 32 + ":0", transferCount=1)
    rule = "An unassigned ticket has no holder, sits at its mint outpoint and has no transfers."
    assert rule in ticket_messages(record)
    found = [v for v in validate(record).violations if v.message == rule]
    assert len(found) == 3  # holder, outpoint and transferCount each reported


def test_transfer_count_within_the_offer(record):
    graph = event_graph()
    offer = next(graph.subjects(RDF.type, URIRef("https://schema.org/Offer")))
    graph.set((offer, CT.maxTransfers, Literal(1, datatype=XSD.integer)))
    record["transferCount"] = 2
    jsonld_to_graph(record, graph)
    assert "transferCount exceeds the event offer's maxTransfers." in messages(graph, TICKET_SHAPE)


def test_four_transfers_in_the_history_are_too_many():
    three = (
        (T1, f"{ASSIGN}:0", BOB, None),
        (T2, f"{T1}:0", CAROL, None),
        (T3, f"{T2}:0", BOB, None),
    )
    assert messages(history(*three), TICKET_SHAPE) == set()
    four = history(*three, (T4, f"{T3}:0", CAROL, None))
    assert "A ticket was transferred more than 3 times." in messages(four, TICKET_SHAPE)


# --- TransferShape --------------------------------------------------------------------


def test_transfer_price_within_the_resale_cap():
    assert messages(history((T1, f"{ASSIGN}:0", BOB, "250.00")), TRANSFER_SHAPE) == set()
    over = history((T1, f"{ASSIGN}:0", BOB, "250.01"))
    assert "The transfer price exceeds the event's resaleCap." in messages(over, TRANSFER_SHAPE)


def test_no_transfer_after_check_in():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))
    check_in(graph, f"{ASSIGN}:0", ALICE, at(10, 30))  # Alice entered, then sold at 11:00
    assert "A ticket cannot be transferred after it was used at the gate." in messages(
        graph, TRANSFER_SHAPE
    )


def test_a_transfer_before_check_in_is_fine():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))
    check_in(graph, f"{T1}:0", BOB, at(19))
    assert messages(graph, TRANSFER_SHAPE) == set()


def test_a_used_ticket_record_blocks_transfers():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))
    record = copy.deepcopy(load_example("ticket-used"))
    record["id"] = str(ticket_iri(TICKET))
    record["mintOutpoint"] = TICKET
    jsonld_to_graph(record, graph)
    assert "A ticket cannot be transferred after it was used at the gate." in messages(
        graph, TRANSFER_SHAPE
    )


def test_a_transfer_must_spend_an_assigned_output():
    graph = event_graph()
    mint_graph(MINT, range(1), organizer=ORG, event=EVENT, graph=graph)
    move_graph(
        "transfer", T1, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=BOB, graph=graph
    )
    assert "A transfer must spend a holder's output; an unassigned ticket is assigned first." in (
        messages(graph, TRANSFER_SHAPE)
    )


def test_an_assignment_must_spend_the_mint_output():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))
    move_graph(
        "assignment",
        T2,
        mint_outpoint=TICKET,
        spent=f"{T1}:0",
        vout=0,
        holder_pubkey=CAROL,
        graph=graph,
    )
    assert "An assignment must spend the ticket's mint output." in messages(graph, TRANSFER_SHAPE)


def test_double_spends_and_foreign_outputs_are_caught():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))
    # A second transfer spends Alice's output again.
    move_graph(
        "transfer",
        T2,
        mint_outpoint=TICKET,
        spent=f"{ASSIGN}:0",
        vout=0,
        holder_pubkey=CAROL,
        graph=graph,
    )
    assert "The spent output was also spent by another transaction (double spend)." in messages(
        graph, TRANSFER_SHAPE
    )
    # A transfer whose new output claims another ticket.
    other = history((T1, f"{ASSIGN}:0", BOB, None))
    other.set((output_iri(f"{T1}:0"), PROV.specializationOf, ticket_iri(f"{MINT}:1")))
    assert "The spent and the new output must carry the same ticket." in messages(
        other, TRANSFER_SHAPE
    )


def test_a_move_needs_one_input_one_output_and_a_txid():
    graph = new_graph()
    move = tx_iri(T1)
    graph.add((move, RDF.type, CT.Transfer))
    graph.add((move, CT.txid, Literal("XYZ")))
    graph.add(
        (move, URIRef("https://schema.org/price"), Literal(Decimal("-1"), datatype=XSD.decimal))
    )
    assert {
        "A move needs exactly one txid (64 lower-case hex).",
        "A move spends exactly one ticket output (prov:used).",
        "A move creates exactly one ticket output (prov:generated).",
        "A move's price must be one non-negative decimal.",
    } <= messages(graph, TRANSFER_SHAPE)


# --- CheckInShape ----------------------------------------------------------------------


def test_one_check_in_per_ticket():
    graph = history()
    check_in(graph, f"{ASSIGN}:0", ALICE, at(19))
    check_in(
        graph,
        f"{ASSIGN}:0",
        ALICE,
        at(19, 5),
        iri=URIRef("https://campus-tickets.example/checkin/again"),
    )
    assert "A ticket can be checked in only once." in messages(graph, CHECK_IN_SHAPE)


def test_check_in_must_use_the_holders_assigned_output():
    graph = history()
    check_in(graph, TICKET, ALICE, at(19))  # the mint output: never assigned
    assert "An unassigned ticket (still at its mint output) cannot be checked in." in messages(
        graph, CHECK_IN_SHAPE
    )
    wrong_key = history()
    check_in(wrong_key, f"{ASSIGN}:0", BOB, at(19))
    assert "The check-in's holder key is not the used output's holder key." in messages(
        wrong_key, CHECK_IN_SHAPE
    )


def test_check_in_with_an_output_of_another_ticket():
    graph = history()
    mint_graph(MINT, range(2), organizer=ORG, event=EVENT, graph=graph)
    check_in(graph, f"{MINT}:1", ALICE, at(19))
    assert "The used output carries another ticket." in messages(graph, CHECK_IN_SHAPE)


def test_check_in_after_the_output_was_spent():
    graph = history((T1, f"{ASSIGN}:0", BOB, None))  # Alice sold at 11:00
    check_in(graph, f"{ASSIGN}:0", ALICE, at(19))
    assert "The used output had already been spent when the ticket was checked in." in messages(
        graph, CHECK_IN_SHAPE
    )


def test_check_in_after_the_event_ended():
    graph = history()
    check_in(graph, f"{ASSIGN}:0", ALICE, at(23, 30))
    assert "A check-in after the event's end is not allowed." in messages(graph, CHECK_IN_SHAPE)


def test_check_in_fields():
    graph = history()
    activity = check_in(graph, f"{ASSIGN}:0", ALICE, at(19))
    graph.set((activity, CT.gateId, Literal("north gate!")))
    graph.remove((activity, PROV.endedAtTime, None))
    graph.set((activity, CT.holderPubkey, Literal("not-a-key")))
    assert {
        "gateId must be one slug of 1-64 letters, digits, '-' or '_'.",
        "A check-in needs exactly one time (xsd:dateTime).",
        "A check-in records exactly one holder key (66 lower-case hex).",
    } <= messages(graph, CHECK_IN_SHAPE)
