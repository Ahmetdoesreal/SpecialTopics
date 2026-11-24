"""DATA-02: repositories over the store, and no direct Oxigraph access left."""

from __future__ import annotations

import copy
import re
from datetime import UTC, datetime
from pathlib import Path

import pytest
from campus_tickets_data import (
    CheckInLog,
    EventRecordError,
    EventRepository,
    ProvenanceLog,
    TicketOutputRepository,
    TicketRepository,
    TicketStore,
)
from campus_tickets_model import load_example
from campus_tickets_model.iri import Outpoint, event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

BASE = "https://campus-tickets.example/"
SRC = Path(__file__).resolve().parents[2] / "services" / "data" / "src" / "campus_tickets_data"
ORG = URIRef("https://campus-tickets.example/org/music-club")
SPRING, WINTER = event_iri("spring-fest-2027"), event_iri("winter-2027")
MINT, WINTER_MINT = "aa" * 32, "a1" * 32
ASSIGN, TRANSFER, ASSIGN2 = "bb" * 32, "cc" * 32, "b2" * 32
ALICE, BOB = "02" + "11" * 32, "03" + "22" * 32
DOORS = datetime(2027, 5, 14, 18, 5, tzinfo=UTC)


def op(txid: str, vout: int = 0) -> Outpoint:
    return Outpoint(txid, vout)


@pytest.fixture
def store() -> TicketStore:
    """Spring: 12 tickets; #0 assigned to Alice then sold to Bob and used, #1 Alice's."""
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(12), organizer=ORG, event=SPRING)
    log.record_mint(WINTER_MINT, range(2), organizer=ORG, event=WINTER)
    log.record_move(
        "assignment", ASSIGN, mint_outpoint=op(MINT), spent=op(MINT), vout=0, holder_pubkey=ALICE
    )
    log.record_move(
        "transfer",
        TRANSFER,
        mint_outpoint=op(MINT),
        spent=op(ASSIGN),
        vout=0,
        holder_pubkey=BOB,
        price="200",
    )
    log.record_move(
        "assignment",
        ASSIGN2,
        mint_outpoint=op(MINT, 1),
        spent=op(MINT, 1),
        vout=0,
        holder_pubkey=ALICE,
    )
    CheckInLog(store, log).record(op(MINT), gate_id="north-1", at=DOORS)
    return store


def event_doc(slug: str = "spring-fest-2027", **changes) -> dict:
    doc = copy.deepcopy(load_example("event-spring-fest-2027"))
    doc["id"] = str(event_iri(slug))
    doc.update(changes)
    return doc


# --- Events --------------------------------------------------------------------


def test_events_round_trip_and_list_in_start_order(store):
    events = EventRepository(store)
    events.save(event_doc("summer", name="Summer", startDate="2027-07-01T18:00:00Z"))
    events.save(event_doc())
    assert events.ids() == ["spring-fest-2027", "summer"]
    spring = events.list()[0]
    assert spring.name == "Spring Fest 2027"
    assert spring.starts_at == datetime(2027, 5, 14, 18, tzinfo=UTC)
    assert spring.capacity == 300 and spring.status == "EventScheduled"
    assert events.get("spring-fest-2027")["name"] == "Spring Fest 2027"
    assert events.get(str(SPRING)) == events.get("spring-fest-2027")


def test_event_get_nests_offer_place_and_organizer(store):
    events = EventRepository(store)
    events.save(event_doc())
    event = events.get("spring-fest-2027")
    assert "@graph" not in event
    assert event["@context"] == "https://campus-tickets.example/contexts/tickets.jsonld"
    assert event["offers"]["priceCurrency"] == "TRY"
    assert event["offers"]["maxTransfers"] == 3
    assert event["location"]["name"] == "Main Campus Amphitheatre"
    assert event["organizer"]["name"] == "Campus Music Club"


def test_saving_again_replaces_the_event(store):
    events = EventRepository(store)
    events.save(event_doc())
    events.save(event_doc(name="Renamed"))
    assert [e.name for e in events.list()] == ["Renamed"]


def test_event_delete_and_exists(store):
    events = EventRepository(store)
    events.save(event_doc())
    assert events.exists("spring-fest-2027")
    assert events.delete("spring-fest-2027") is True
    assert events.delete("spring-fest-2027") is False
    assert not events.exists("spring-fest-2027") and events.get("spring-fest-2027") is None


def test_event_list_ignores_tickets_and_transactions(store):
    assert EventRepository(store).list() == []


@pytest.mark.parametrize(
    "doc",
    [
        "not a dict",
        {**load_example("event-spring-fest-2027"), "type": "Place"},
        {
            **load_example("event-spring-fest-2027"),
            "id": "https://campus-tickets.example/tx/" + "aa" * 32,
        },
        {**load_example("event-spring-fest-2027"), "id": "https://elsewhere.example/event/x"},
    ],
    ids=["not a dict", "wrong type", "not an event iri", "foreign iri"],
)
def test_event_save_rejects_other_records(store, doc):
    with pytest.raises(EventRecordError):
        EventRepository(store).save(doc)


@pytest.mark.parametrize("bad", ["bad slug!", "https://campus-tickets.example/ticket/x", "<x>"])
def test_event_lookups_check_their_input(store, bad):
    with pytest.raises(ValueError):
        EventRepository(store).get(bad)


# --- Tickets -------------------------------------------------------------------


def test_ticket_state_comes_from_the_graphs(store):
    tickets = TicketRepository(store)
    used = tickets.get(op(MINT))
    assert used.status == "used"
    assert used.outpoint == op(TRANSFER) and used.holder_pubkey == BOB
    assert used.transfer_count == 1  # the first assignment is not a transfer
    assert used.checked_in_at == DOORS
    assert used.event == str(SPRING)
    assigned = tickets.get(op(MINT, 1))
    assert (assigned.status, assigned.holder_pubkey, assigned.outpoint) == (
        "assigned",
        ALICE,
        op(ASSIGN2),
    )
    fresh = tickets.get(op(MINT, 2))
    assert (fresh.status, fresh.holder_pubkey, fresh.outpoint) == ("unassigned", None, op(MINT, 2))
    assert tickets.get(op("dd" * 32)) is None


def test_tickets_for_an_event_in_vout_order(store):
    tickets = TicketRepository(store).for_event("spring-fest-2027")
    assert [t.mint_outpoint.vout for t in tickets] == list(range(12))  # 10 after 9, not after 1
    assert [t.mint_outpoint for t in TicketRepository(store).for_event(str(WINTER))] == [
        op(WINTER_MINT, 0),
        op(WINTER_MINT, 1),
    ]
    assert TicketRepository(store).for_event("no-such-event") == []


def test_held_by_follows_the_current_output_only(store):
    tickets = TicketRepository(store)
    assert [t.mint_outpoint for t in tickets.held_by(ALICE)] == [op(MINT, 1)]  # sold #0 to Bob
    assert [t.mint_outpoint for t in tickets.held_by(BOB)] == [op(MINT)]
    assert tickets.held_by("02" + "99" * 32) == []
    with pytest.raises(ValueError):
        tickets.held_by('02" } } DROP ALL #')


def test_ticket_counts(store):
    tickets = TicketRepository(store)
    assert tickets.count() == 14
    assert tickets.count("spring-fest-2027") == 12 and tickets.count(str(WINTER)) == 2
    assert len(tickets.all()) == 14


def test_one_row_per_ticket_even_with_transfers_and_check_in(store):
    rows = TicketRepository(store).all()
    assert len({row.mint_outpoint for row in rows}) == len(rows)


def test_ticket_queries_only_take_checked_values(store):
    tickets = TicketRepository(store)
    with pytest.raises(ValueError):
        tickets.get("nope")
    with pytest.raises(ValueError):
        tickets.for_event("https://campus-tickets.example/event/a> } DROP ALL {")
    with pytest.raises(ValueError):
        tickets.held_by('02" } DROP ALL {')


# --- Outputs -------------------------------------------------------------------


def test_unspent_outputs_are_the_current_ones(store):
    outputs = TicketOutputRepository(store)
    unspent = outputs.unspent()
    assert len(unspent) == 14
    assert op(TRANSFER) in {o.outpoint for o in unspent}
    assert op(MINT) not in {o.outpoint for o in unspent}
    assert op(ASSIGN) not in {o.outpoint for o in unspent}
    assert [o.outpoint for o in outputs.unspent("winter-2027")] == [
        op(WINTER_MINT, 0),
        op(WINTER_MINT, 1),
    ]


def test_output_details(store):
    outputs = TicketOutputRepository(store)
    moved = outputs.get(op(TRANSFER))
    assert (moved.kind, moved.ticket, moved.holder_pubkey, moved.spent_by) == (
        "transfer",
        op(MINT),
        BOB,
        None,
    )
    assert outputs.spent_by(op(MINT)) == ASSIGN
    assert outputs.spent_by(op(ASSIGN)) == TRANSFER
    assert outputs.ticket_of(op(ASSIGN)) == op(MINT)
    assert outputs.get(op("dd" * 32)) is None and outputs.ticket_of(op("dd" * 32)) is None
    assert sorted(o.kind for o in outputs.of_ticket(op(MINT))) == [
        "assignment",
        "mint",
        "transfer",
    ]


def test_repositories_agree_with_provenance(store):
    log = ProvenanceLog(store)
    for record in TicketRepository(store).all():
        current = log.current(record.mint_outpoint)
        assert record.outpoint == current.outpoint
        assert record.holder_pubkey == current.holder_pubkey
        assert record.transfer_count == log.transfer_count(record.mint_outpoint)


# --- Store SPARQL layer --------------------------------------------------------


def test_select_returns_plain_values_and_none_for_unbound(store):
    rows = store.select(
        "SELECT ?x ?missing WHERE { VALUES ?x { <https://a.example/> 'lit' }"
        " OPTIONAL { ?x ?p ?missing } }"
    )
    assert rows == [
        {"x": "https://a.example/", "missing": None},
        {"x": "lit", "missing": None},
    ]


def test_select_ask_construct_check_the_query_kind(store):
    with pytest.raises(ValueError):
        store.select("ASK { ?s ?p ?o }")
    with pytest.raises(ValueError):
        store.ask("SELECT * WHERE { ?s ?p ?o }")
    assert store.ask("ASK { GRAPH ?g { ?s ?p ?o } }") is True
    graph = store.construct("CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 3")
    assert len(graph) == 3


def test_no_module_reaches_past_the_store():
    for path in SRC.glob("*.py"):
        if path.name == "store.py":
            continue
        text = path.read_text()
        assert not re.search(r"\.oxigraph\b", text), path.name
        assert "pyoxigraph" not in text, path.name
