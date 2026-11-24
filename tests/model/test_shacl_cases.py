"""MODEL-05: valid and invalid records for every constraint, readable messages, versions.

Invalid records for the property constraints are generated from the shapes
themselves: for each property shape and each of its constraints the matching
record is broken in exactly that way (a missing value, a value too large, of the
wrong type…). The SPARQL rules get hand-written histories. A coverage test makes
sure every constraint in the shapes is broken by at least one case, so a new
constraint cannot ship untested.
"""

from __future__ import annotations

import copy
from datetime import UTC, datetime
from decimal import Decimal
from functools import cache

import pytest
from campus_tickets_model.iri import event_iri, key_iri, output_iri, ticket_iri
from campus_tickets_model.jsonld import load_example
from campus_tickets_model.prov import PROV, mint_graph, move_graph
from campus_tickets_model.rdf import CT, jsonld_to_graph
from campus_tickets_model.shacl import (
    _shapes,
    lock_problem,
    read_lock,
    shape_hashes,
    shapes_version,
    validate,
)
from campus_tickets_model.shacl.__main__ import main as shacl_cli
from campus_tickets_model.shacl.explain import explain, explain_all, field_name
from rdflib import RDF, RDFS, Graph, Literal, URIRef
from rdflib.collection import Collection
from rdflib.namespace import SH, XSD

pytestmark = [
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
    pytest.mark.filterwarnings("ignore:NotImplemented should not be used:DeprecationWarning"),
]

SCHEMA = "https://schema.org/"
MINT, ASSIGN = "aa" * 32, "bb" * 32
T1, T2, T3, T4 = "c1" * 32, "c2" * 32, "c3" * 32, "c4" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE, BOB, CAROL = "02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32
TICKET = f"{MINT}:0"


def at(hour: int, minute: int = 0) -> datetime:
    return datetime(2027, 5, 14, hour, minute, tzinfo=UTC)


def event_graph() -> Graph:
    return jsonld_to_graph(load_example("event-spring-fest-2027"))


def history(*transfers, graph: Graph | None = None) -> Graph:
    """Event, mint of two tickets, ticket 0 assigned to Alice, then the transfers."""
    graph = graph if graph is not None else event_graph()
    mint_graph(MINT, range(2), organizer=ORG, event=EVENT, at=at(9), graph=graph)
    move_graph(
        "assignment", ASSIGN, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=ALICE,
        at=at(10), graph=graph,
    )  # fmt: skip
    for hour, (txid, spent, holder, price) in enumerate(transfers, start=11):
        move_graph(
            "transfer", txid, mint_outpoint=TICKET, spent=spent, vout=0, holder_pubkey=holder,
            at=at(hour), price=price, graph=graph,
        )  # fmt: skip
    return graph


def check_in(graph, output, holder, when, *, ticket=TICKET, iri=None):
    activity = iri or URIRef(f"https://campus-tickets.example/checkin/{ticket}")
    graph.add((activity, RDF.type, PROV.Activity))
    graph.add((activity, RDF.type, CT.CheckIn))
    graph.add((activity, PROV.used, output_iri(output)))
    graph.add((activity, CT.ticket, ticket_iri(ticket)))
    graph.add((activity, CT.forEvent, EVENT))
    graph.add((activity, PROV.wasAssociatedWith, key_iri(holder)))
    graph.add((activity, CT.holderPubkey, Literal(holder)))
    graph.add((activity, CT.gateId, Literal("north-1")))
    graph.add((activity, PROV.endedAtTime, Literal(when.isoformat(), datatype=XSD.dateTime)))
    return activity


def full_history() -> Graph:
    """A ticket assigned, transferred and used at the gate, plus a ticket record."""
    graph = history((T1, f"{ASSIGN}:0", BOB, "200.00"))
    check_in(graph, f"{T1}:0", BOB, at(19))
    return graph


def ticket_record(name="ticket-assigned") -> Graph:
    return jsonld_to_graph(copy.deepcopy(load_example(name)))


# --- Valid records ----------------------------------------------------------------------


def _event(**changes) -> Graph:
    record = copy.deepcopy(load_example("event-spring-fest-2027"))
    offer = changes.pop("offer", {})
    for key, value in changes.items():
        if value is None:
            record.pop(key, None)
        else:
            record[key] = value
    record["offers"].update(offer)
    return jsonld_to_graph(record)


VALID = {
    "event as published": event_graph,
    "smallest event": lambda: _event(maximumAttendeeCapacity=1, description=None, location=None),
    "largest event": lambda: _event(maximumAttendeeCapacity=300, name="x" * 200),
    "cancelled event": lambda: _event(eventStatus="EventCancelled"),
    "free event, no resale": lambda: _event(
        offer={"price": "0", "resaleCap": "0", "maxTransfers": 0}
    ),
    "resale cap equal to price": lambda: _event(offer={"resaleCap": "250.00"}),
    "unassigned ticket": lambda: ticket_record("ticket-unassigned"),
    "assigned ticket": lambda: ticket_record("ticket-assigned"),
    "used ticket": lambda: ticket_record("ticket-used"),
    "minted and assigned": history,
    "three transfers, the last at the cap": lambda: history(
        (T1, f"{ASSIGN}:0", BOB, "200.00"),
        (T2, f"{T1}:0", CAROL, "250.00"),
        (T3, f"{T2}:0", ALICE, None),
    ),
    "transferred then used": full_history,
    "used at the last second": lambda: check_in(history(), f"{ASSIGN}:0", ALICE, at(23)) and None,
}


@pytest.mark.parametrize("name", sorted(VALID))
def test_valid_records_conform(name):
    graph = VALID[name]()
    if graph is None:  # built in place (check_in returns the activity)
        graph = history()
        check_in(graph, f"{ASSIGN}:0", ALICE, at(23))
    result = validate(graph)
    assert result.conforms, explain_all(result.violations, "en")
    assert result.shapes_version == shapes_version()


# --- Invalid records generated from the property constraints -------------------------------

PARAMS = {
    SH.minCount: "MinCountConstraintComponent",
    SH.maxCount: "MaxCountConstraintComponent",
    SH.datatype: "DatatypeConstraintComponent",
    SH.minLength: "MinLengthConstraintComponent",
    SH.maxLength: "MaxLengthConstraintComponent",
    SH.minInclusive: "MinInclusiveConstraintComponent",
    SH.maxInclusive: "MaxInclusiveConstraintComponent",
    SH.pattern: "PatternConstraintComponent",
    SH["in"]: "InConstraintComponent",
    SH["class"]: "ClassConstraintComponent",
    SH.nodeKind: "NodeKindConstraintComponent",
    SH.lessThan: "LessThanConstraintComponent",
    SH.lessThanOrEquals: "LessThanOrEqualsConstraintComponent",
}

# Which record (and which node in it) each node shape is exercised on.
BASES = {
    CT.EventShape: (event_graph, URIRef(SCHEMA + "MusicEvent")),
    CT.ResaleRuleShape: (event_graph, URIRef(SCHEMA + "Offer")),
    CT.TicketShape: (ticket_record, URIRef(SCHEMA + "Ticket")),
    CT.TransferShape: (full_history, CT.Transfer),
    CT.CheckInShape: (full_history, CT.CheckIn),
}

# A valid value for optional properties the base records leave out.
SAMPLES = {
    URIRef(SCHEMA + "priceCurrency"): Literal("TRY"),
    URIRef(SCHEMA + "totalPrice"): Literal(Decimal("250.00"), datatype=XSD.decimal),
    URIRef(SCHEMA + "price"): Literal(Decimal("200.00"), datatype=XSD.decimal),
    PROV.endedAtTime: Literal(at(11).isoformat(), datatype=XSD.dateTime),
    CT.forEvent: EVENT,
    URIRef(SCHEMA + "description"): Literal("Açık hava konseri"),
    URIRef(SCHEMA + "ticketNumber"): Literal("0"),
}


def _bump(value: Literal, by: int) -> Literal:
    if value.datatype == XSD.dateTime:
        return Literal(f"2027-05-14T0{1 + by % 8}:00:00+00:00", datatype=XSD.dateTime)
    if value.datatype in (XSD.integer, XSD.decimal):
        return Literal(Decimal(str(value)) + by, datatype=value.datatype)
    return Literal(f"{value}-{by}", datatype=value.datatype)


def _break(graph: Graph, focus, path, predicate, param):
    """Change ``graph`` so ``focus``'s ``path`` violates ``predicate`` = ``param``."""
    values = list(graph.objects(focus, path))
    if not values and predicate != SH.minCount:
        values = [SAMPLES[path]]
        graph.add((focus, path, values[0]))
    current = values[0] if values else None

    def replace(new):
        graph.remove((focus, path, None))
        graph.add((focus, path, new))

    if predicate == SH.minCount:
        graph.remove((focus, path, None))
    elif predicate == SH.maxCount:
        for extra in range(1, int(param) + 1):
            new = (
                _bump(current, extra)
                if isinstance(current, Literal)
                else URIRef(f"{current}-{extra}")
            )
            graph.add((focus, path, new))
    elif predicate == SH.datatype:
        replace(Literal(7) if param == XSD.string else Literal("not a value"))
    elif predicate == SH.minLength:
        replace(Literal(""))
    elif predicate == SH.maxLength:
        replace(Literal("x" * (int(param) + 1)))
    elif predicate == SH.minInclusive:
        replace(Literal(param.toPython() - 1, datatype=current.datatype))
    elif predicate == SH.maxInclusive:
        replace(Literal(param.toPython() + 1, datatype=current.datatype))
    elif predicate == SH.pattern:
        replace(Literal("NOT VALID!"))
    elif predicate == SH["in"]:
        allowed = list(Collection(_shapes(), param))
        replace(URIRef(SCHEMA + "Bogus") if isinstance(allowed[0], URIRef) else Literal("bogus"))
    elif predicate == SH["class"]:
        replace(URIRef("https://campus-tickets.example/not-typed"))
    elif predicate == SH.nodeKind:
        replace(Literal("not an IRI"))
    elif predicate == SH.lessThan:
        replace(next(graph.objects(focus, param)))
    elif predicate == SH.lessThanOrEquals:
        other = next(graph.objects(focus, param))
        replace(Literal(Decimal(str(other)) + 1, datatype=other.datatype))
    else:  # pragma: no cover - PARAMS lists what is handled
        raise AssertionError(predicate)


@cache
def property_cases() -> list[tuple[str, URIRef, URIRef, URIRef, object]]:
    shapes = _shapes()
    cases = []
    for node_shape in BASES:
        for prop in shapes.objects(node_shape, SH.property):
            path = shapes.value(prop, SH.path)
            for predicate, component in PARAMS.items():
                param = shapes.value(prop, predicate)
                if param is not None:
                    short = component.removesuffix("ConstraintComponent")
                    name = f"{str(prop).rsplit('#', 1)[-1]}:{short}"
                    cases.append((name, node_shape, prop, path, predicate, param, component))
    return sorted(cases, key=lambda case: case[0])


@pytest.mark.parametrize("case", property_cases(), ids=lambda case: case[0])
def test_each_property_constraint_is_enforced_and_explained(case):
    _, node_shape, prop, path, predicate, param, component = case
    build, target = BASES[node_shape]
    graph = build()
    focus = next(graph.subjects(RDF.type, target))
    _break(graph, focus, path, predicate, param)
    result = validate(graph)
    hits = [
        v for v in result.violations if v.source_shape == str(prop) and v.component == component
    ]
    assert hits, explain_all(result.violations, "en")
    tr, en = explain(hits[0], "tr"), explain(hits[0], "en")
    # The sentence names the field and is not just the shape's general message.
    assert field_name(str(prop), "tr").lower() in tr.lower()
    assert field_name(str(prop), "en").lower() in en.lower()
    assert tr != hits[0].message_in("tr") and en != hits[0].message
    assert tr[0].isupper() and en[0].isupper() and tr.endswith(".") and en.endswith(".")


# --- Invalid histories for the SPARQL rules --------------------------------------------------


def _offer_max_one() -> Graph:
    graph = event_graph()
    offer = next(graph.subjects(RDF.type, URIRef(SCHEMA + "Offer")))
    graph.set((offer, CT.maxTransfers, Literal(1, datatype=XSD.integer)))
    record = copy.deepcopy(load_example("ticket-assigned"))
    record["transferCount"] = 2
    return jsonld_to_graph(record, graph)


def _ticket(change: dict, name="ticket-assigned") -> Graph:
    record = copy.deepcopy(load_example(name))
    for key, value in change.items():
        if value is None:
            record.pop(key, None)
        else:
            record[key] = value
    return jsonld_to_graph(record)


def _with(graph: Graph, step) -> Graph:
    step(graph)
    return graph


SPARQL_CASES = {
    "TicketShape-iri": lambda: _ticket({"id": "https://campus-tickets.example/ticket/other"}),
    "TicketShape-holderWhenAssigned": lambda: _ticket({"holderPubkey": None}),
    "TicketShape-unassignedIsFresh": lambda: _ticket({"holderPubkey": ALICE}, "ticket-unassigned"),
    "TicketShape-transferCountWithinOffer": _offer_max_one,
    "TicketShape-atMostThreeTransfers": lambda: history(
        (T1, f"{ASSIGN}:0", BOB, None),
        (T2, f"{T1}:0", CAROL, None),
        (T3, f"{T2}:0", BOB, None),
        (T4, f"{T3}:0", CAROL, None),
    ),
    "TransferShape-priceWithinResaleCap": lambda: history((T1, f"{ASSIGN}:0", BOB, "250.01")),
    "TransferShape-notAfterCheckIn": lambda: _with(
        history((T1, f"{ASSIGN}:0", BOB, None)),
        lambda g: check_in(g, f"{ASSIGN}:0", ALICE, at(10, 30)),
    ),
    "TransferShape-transferSpendsAssigned": lambda: _with(
        event_graph(),
        lambda g: (
            mint_graph(MINT, range(1), organizer=ORG, event=EVENT, graph=g),
            move_graph(
                "transfer",
                T1,
                mint_outpoint=TICKET,
                spent=TICKET,
                vout=0,
                holder_pubkey=BOB,
                graph=g,
            ),  # fmt: skip
        ),
    ),
    "TransferShape-assignmentSpendsMint": lambda: _with(
        history((T1, f"{ASSIGN}:0", BOB, None)),
        lambda g: move_graph(
            "assignment",
            T2,
            mint_outpoint=TICKET,
            spent=f"{T1}:0",
            vout=0,
            holder_pubkey=CAROL,
            graph=g,
        ),  # fmt: skip
    ),
    "TransferShape-spentOnce": lambda: _with(
        history((T1, f"{ASSIGN}:0", BOB, None)),
        lambda g: move_graph(
            "transfer",
            T2,
            mint_outpoint=TICKET,
            spent=f"{ASSIGN}:0",
            vout=0,
            holder_pubkey=CAROL,
            graph=g,
        ),  # fmt: skip
    ),
    "TransferShape-sameTicket": lambda: _with(
        history((T1, f"{ASSIGN}:0", BOB, None)),
        lambda g: g.set((output_iri(f"{T1}:0"), PROV.specializationOf, ticket_iri(f"{MINT}:1"))),
    ),
    "CheckInShape-oncePerTicket": lambda: _with(
        history(),
        lambda g: (
            check_in(g, f"{ASSIGN}:0", ALICE, at(19)),
            check_in(
                g,
                f"{ASSIGN}:0",
                ALICE,
                at(19, 5),
                iri=URIRef("https://campus-tickets.example/checkin/again"),
            ),  # fmt: skip
        ),
    ),
    "CheckInShape-assignedOutput": lambda: _with(
        history(), lambda g: check_in(g, TICKET, ALICE, at(19))
    ),
    "CheckInShape-sameHolder": lambda: _with(
        history(), lambda g: check_in(g, f"{ASSIGN}:0", BOB, at(19))
    ),
    "CheckInShape-outputOfTicket": lambda: _with(
        history(), lambda g: check_in(g, f"{MINT}:1", ALICE, at(19))
    ),
    "CheckInShape-outputNotSpentBefore": lambda: _with(
        history((T1, f"{ASSIGN}:0", BOB, None)),
        lambda g: check_in(g, f"{ASSIGN}:0", ALICE, at(19)),
    ),
    "CheckInShape-beforeEventEnd": lambda: _with(
        history(), lambda g: check_in(g, f"{ASSIGN}:0", ALICE, at(23, 30))
    ),
}


@pytest.mark.parametrize("rule", sorted(SPARQL_CASES))
def test_each_sparql_rule_is_enforced_with_its_own_message(rule):
    constraint = str(CT[rule])
    result = validate(SPARQL_CASES[rule]())
    hits = [v for v in result.violations if v.constraint == constraint]
    assert hits, explain_all(result.violations, "en")
    messages = dict(hits[0].messages)
    assert set(messages) == {"en", "tr"}
    assert explain(hits[0], "tr") == messages["tr"]
    assert explain(hits[0], "en") == messages["en"] == hits[0].message


def test_every_constraint_in_the_shapes_has_a_case():
    """A new constraint (or rule) needs a case here before it ships."""
    shapes = _shapes()
    covered = {(case[2], case[4]) for case in property_cases()}
    for prop in set(shapes.subjects(SH.path, None)):
        for predicate in PARAMS:
            if shapes.value(prop, predicate) is not None:
                assert (prop, predicate) in covered, f"{prop} {predicate}"
    rules = {str(r).rsplit("#", 1)[-1] for r in shapes.subjects(SH.select, None)}
    assert rules == set(SPARQL_CASES)
    used = {p for p, o in shapes.predicate_objects() if str(p).startswith(str(SH))}
    used |= {p for s in shapes.subjects(SH.path, None) for p in shapes.predicates(s)}
    handled = set(PARAMS) | {
        SH.path, SH.name, SH.message, SH.property, SH.sparql, SH.targetClass, SH.select,
        SH.declare, SH.prefixes, SH.prefix, SH.namespace, SH.severity, SH.deactivated,
        SH.targetSubjectsOf, SH.targetObjectsOf, RDF.type, RDFS.comment,
    }  # fmt: skip
    assert used <= handled, f"constraint kinds without generated cases: {used - handled}"


# --- Messages ---------------------------------------------------------------------------


def test_every_shape_message_and_field_name_exists_in_both_languages():
    shapes = _shapes()
    for owner in set(shapes.subjects(SH.message, None)):
        langs = {m.language for m in shapes.objects(owner, SH.message)}
        assert langs == {"en", "tr"}, owner
    for prop in set(shapes.subjects(SH.path, None)):
        langs = {n.language for n in shapes.objects(prop, SH.name)}
        assert langs == {"en", "tr"}, prop


def test_explained_examples():
    record = copy.deepcopy(load_example("event-spring-fest-2027"))
    record["maximumAttendeeCapacity"] = 301
    record["offers"]["priceCurrency"] = "try"
    del record["name"]
    record["eventStatus"] = "EventPostponed"
    texts = explain_all(validate(record).violations, "tr")
    assert "Kapasite en çok 300 olabilir; 301 verildi." in texts
    assert "Para birimi biçimi geçersiz: “try”." in texts
    assert "Ad eksik." in texts
    assert (
        "Etkinlik durumu şunlardan biri olmalı: EventScheduled, EventCancelled; "
        "“EventPostponed” verildi." in texts
    )
    english = explain_all(validate(record).violations, "en")
    assert "Capacity can be at most 300; got 301." in english
    with pytest.raises(ValueError):
        explain(validate(record).violations[0], "de")


def test_the_english_message_stays_the_default():
    record = copy.deepcopy(load_example("event-spring-fest-2027"))
    record["maximumAttendeeCapacity"] = 0
    (violation,) = validate(record).violations
    assert violation.message == "maximumAttendeeCapacity must be one integer between 1 and 300."
    assert violation.message_in("tr") == "Kapasite 1 ile 300 arasında tek bir tam sayı olmalı."
    assert violation.message_in("de") == violation.message


# --- Versioning -----------------------------------------------------------------------------


def test_shapes_carry_their_version_and_the_lock_matches():
    assert shapes_version() == read_lock()["version"] == "1.1.0"
    assert lock_problem() is None
    assert set(read_lock()["files"]) == set(shape_hashes())
    assert shacl_cli(["check"]) == 0


def test_a_changed_shape_without_a_version_bump_is_caught(monkeypatch):
    import campus_tickets_model.shacl as shacl

    changed = dict(shape_hashes(), **{"event.ttl": "0" * 64})
    monkeypatch.setattr(shacl, "shape_hashes", lambda: changed)
    assert "bump owl:versionInfo" in shacl.lock_problem()
    monkeypatch.setattr(shacl, "shapes_version", lambda: "1.2.0")
    assert "run the lock command" in shacl.lock_problem()
