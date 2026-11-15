"""MODEL-03: ResaleRuleShape (resaleCap <= price, maxTransfers <= 3) and shape files."""

from __future__ import annotations

import copy

import pytest
from campus_tickets_model.jsonld import load_example
from campus_tickets_model.rdf import CT, SCHEMA
from campus_tickets_model.shacl import (
    EVENT_SHAPE,
    MAX_TRANSFERS,
    RESALE_RULE_SHAPE,
    SHAPE_FILES,
    load_shapes,
    shapes_text,
    validate,
)
from rdflib import Literal, URIRef
from rdflib.namespace import RDF, SH, XSD

# rdflib's JSON-LD parser still builds a ConjunctiveGraph internally.
pytestmark = [
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
    # rdflib compares an ill-typed decimal ("free") with NotImplemented internally.
    pytest.mark.filterwarnings("ignore:NotImplemented should not be used:DeprecationWarning"),
]

OFFER_IRI = "https://campus-tickets.example/event/spring-fest-2027/offer"


@pytest.fixture
def event() -> dict:
    return copy.deepcopy(load_example("event-spring-fest-2027"))


def offer_violations(record) -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for violation in validate(record).violations:
        assert violation.focus_node == OFFER_IRI, violation
        found.setdefault(violation.path, set()).add(violation.component)
    return found


@pytest.mark.parametrize(
    ("price", "cap"),
    [
        ("250.00", "250.00"),  # equal is allowed
        ("250.00", "250"),  # same value, different lexical form
        ("250.00", "0"),
        ("0", "0"),  # free event, no resale value
        ("1000", "999.99"),  # numeric, not string, comparison ("999.99" > "1000" as text)
    ],
)
def test_resale_cap_within_price_conforms(event, price, cap):
    event["offers"].update(price=price, resaleCap=cap)
    assert validate(event).conforms


@pytest.mark.parametrize(
    ("price", "cap"),
    [("250.00", "250.01"), ("250", "300"), ("0", "0.01"), ("99.99", "100")],
)
def test_resale_cap_above_price_is_rejected(event, price, cap):
    event["offers"].update(price=price, resaleCap=cap)
    violations = offer_violations(event)
    assert violations == {str(CT.resaleCap): {"LessThanOrEqualsConstraintComponent"}}


@pytest.mark.parametrize("max_transfers", [0, 1, 2, 3])
def test_up_to_three_transfers(event, max_transfers):
    event["offers"]["maxTransfers"] = max_transfers
    assert validate(event).conforms


@pytest.mark.parametrize(
    ("max_transfers", "component"),
    [
        (4, "MaxInclusiveConstraintComponent"),
        (-1, "MinInclusiveConstraintComponent"),
        (2.5, "DatatypeConstraintComponent"),
    ],
)
def test_transfer_limit(event, max_transfers, component):
    event["offers"]["maxTransfers"] = max_transfers
    assert component in offer_violations(event)[str(CT.maxTransfers)]


@pytest.mark.parametrize(
    ("change", "path", "component"),
    [
        (lambda o: o.pop("resaleCap"), CT.resaleCap, "MinCountConstraintComponent"),
        (lambda o: o.pop("maxTransfers"), CT.maxTransfers, "MinCountConstraintComponent"),
        (lambda o: o.pop("price"), SCHEMA.price, "MinCountConstraintComponent"),
        (lambda o: o.update(price="-1"), SCHEMA.price, "MinInclusiveConstraintComponent"),
        (lambda o: o.update(price="free"), SCHEMA.price, "DatatypeConstraintComponent"),
        (
            lambda o: o.update(resaleCap="-1", price="-1"),
            CT.resaleCap,
            "MinInclusiveConstraintComponent",
        ),
        (
            lambda o: o.update(priceCurrency="try"),
            SCHEMA.priceCurrency,
            "PatternConstraintComponent",
        ),
        (lambda o: o.pop("priceCurrency"), SCHEMA.priceCurrency, "MinCountConstraintComponent"),
        (lambda o: o.update(resaleCap=["10", "20"]), CT.resaleCap, "MaxCountConstraintComponent"),
    ],
)
def test_invalid_offer(event, change, path, component):
    change(event["offers"])
    assert component in offer_violations(event).get(str(path), set())


def test_standalone_offer_is_validated(event):
    offer = {"@context": event["@context"], **event["offers"], "resaleCap": "500"}
    assert offer_violations(offer) == {str(CT.resaleCap): {"LessThanOrEqualsConstraintComponent"}}


def test_shape_limit_matches_constant():
    shapes = load_shapes()
    limit = shapes.value(CT["ResaleRuleShape-maxTransfers"], SH.maxInclusive)
    assert limit == Literal(MAX_TRANSFERS, datatype=XSD.integer)


def test_shapes_target_the_schema_org_classes():
    shapes = load_shapes()
    assert shapes.value(EVENT_SHAPE, SH.targetClass) == SCHEMA.MusicEvent
    assert shapes.value(RESALE_RULE_SHAPE, SH.targetClass) == SCHEMA.Offer


def test_every_property_shape_has_a_path_and_message():
    shapes = load_shapes()
    for node_shape in shapes.subjects(RDF.type, SH.NodeShape):
        properties = list(shapes.objects(node_shape, SH.property))
        assert properties, node_shape
        for prop in properties:
            assert isinstance(shapes.value(prop, SH.path), URIRef), prop
            assert shapes.value(prop, SH.message), prop


def test_load_shapes_returns_an_independent_copy():
    first = load_shapes()
    first.remove((None, None, None))
    assert len(load_shapes()) > 0


def test_shape_files():
    assert SHAPE_FILES[:3] == ("prefixes.ttl", "event.ttl", "resale.ttl")
    assert "ResaleRuleShape" in shapes_text("resale.ttl")
    with pytest.raises(ValueError, match="unknown shapes file"):
        shapes_text("../pyproject.toml")
