"""MODEL-03: EventShape on schema:MusicEvent records."""

from __future__ import annotations

import copy

import pytest
from campus_tickets_model.jsonld import example_names, load_example
from campus_tickets_model.rdf import CT, SCHEMA
from campus_tickets_model.shacl import validate
from rdflib import URIRef

# rdflib's JSON-LD parser still builds a ConjunctiveGraph internally.
pytestmark = [
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
]

EVENT_IRI = "https://campus-tickets.example/event/spring-fest-2027"


@pytest.fixture
def event() -> dict:
    return copy.deepcopy(load_example("event-spring-fest-2027"))


def event_violations(record) -> dict[str, set[str]]:
    """{path: {component, ...}} for violations on the event node only."""
    found: dict[str, set[str]] = {}
    for violation in validate(record).violations:
        if violation.focus_node == EVENT_IRI:
            found.setdefault(violation.path, set()).add(violation.component)
    return found


def test_example_event_conforms(event):
    result = validate(event)
    assert result.conforms, result.violations
    assert result.violations == ()


@pytest.mark.parametrize("name", example_names())
def test_every_example_record_conforms(name):
    assert validate(load_example(name)).conforms


def test_description_is_optional(event):
    del event["description"]
    assert validate(event).conforms


def test_location_is_optional(event):
    del event["location"]
    assert validate(event).conforms


@pytest.mark.parametrize(
    ("change", "path", "component"),
    [
        (lambda e: e.pop("name"), SCHEMA.name, "MinCountConstraintComponent"),
        (lambda e: e.update(name=""), SCHEMA.name, "MinLengthConstraintComponent"),
        (lambda e: e.update(name="x" * 201), SCHEMA.name, "MaxLengthConstraintComponent"),
        (lambda e: e.update(name=["A", "B"]), SCHEMA.name, "MaxCountConstraintComponent"),
        (
            lambda e: e.update(description="x" * 2001),
            SCHEMA.description,
            "MaxLengthConstraintComponent",
        ),
        (lambda e: e.pop("startDate"), SCHEMA.startDate, "MinCountConstraintComponent"),
        (lambda e: e.pop("endDate"), SCHEMA.endDate, "MinCountConstraintComponent"),
        (lambda e: e.update(startDate="tomorrow"), SCHEMA.startDate, "DatatypeConstraintComponent"),
        (lambda e: e.update(eventStatus="SoldOut"), SCHEMA.eventStatus, "InConstraintComponent"),
        (lambda e: e.pop("eventStatus"), SCHEMA.eventStatus, "MinCountConstraintComponent"),
        (
            lambda e: e.update(maximumAttendeeCapacity=0),
            SCHEMA.maximumAttendeeCapacity,
            "MinInclusiveConstraintComponent",
        ),
        (
            lambda e: e.update(maximumAttendeeCapacity=301),
            SCHEMA.maximumAttendeeCapacity,
            "MaxInclusiveConstraintComponent",
        ),
        (
            lambda e: e.update(maximumAttendeeCapacity=1.5),
            SCHEMA.maximumAttendeeCapacity,
            "DatatypeConstraintComponent",
        ),
        (
            lambda e: e.pop("maximumAttendeeCapacity"),
            SCHEMA.maximumAttendeeCapacity,
            "MinCountConstraintComponent",
        ),
        (lambda e: e.pop("organizer"), SCHEMA.organizer, "MinCountConstraintComponent"),
        (
            lambda e: e["organizer"].update(type="Place"),
            SCHEMA.organizer,
            "ClassConstraintComponent",
        ),
        (
            lambda e: e["location"].update(type="Organization"),
            SCHEMA.location,
            "ClassConstraintComponent",
        ),
        (lambda e: e.pop("offers"), SCHEMA.offers, "MinCountConstraintComponent"),
    ],
)
def test_invalid_event(event, change, path, component):
    change(event)
    violations = event_violations(event)
    assert component in violations.get(str(path), set()), violations


def test_end_must_be_after_start(event):
    event["endDate"] = event["startDate"]
    assert "LessThanConstraintComponent" in event_violations(event)[str(SCHEMA.startDate)]
    event["endDate"] = "2027-05-14T17:59:59Z"
    assert "LessThanConstraintComponent" in event_violations(event)[str(SCHEMA.startDate)]


def test_dates_compare_as_instants_across_offsets(event):
    # 20:30+03:00 == 17:30Z, before the 18:00Z start.
    event["endDate"] = "2027-05-14T20:30:00+03:00"
    assert not validate(event).conforms
    event["endDate"] = "2027-05-14T21:30:00+03:00"
    assert validate(event).conforms


def test_two_offers_are_rejected(event):
    second = {**event["offers"], "id": EVENT_IRI + "/offer-2"}
    event["offers"] = [event["offers"], second]
    assert "MaxCountConstraintComponent" in event_violations(event)[str(SCHEMA.offers)]


def test_offer_violations_are_reported_with_the_event(event):
    event["name"] = ""
    event["offers"]["resaleCap"] = "300.00"
    result = validate(event)
    assert not result.conforms
    assert {v.path for v in result.violations} == {str(SCHEMA.name), str(CT.resaleCap)}


def test_violation_details(event):
    event["maximumAttendeeCapacity"] = 301
    (violation,) = validate(event).violations
    assert violation.focus_node == EVENT_IRI
    assert violation.value == "301"
    assert violation.severity == "Violation"
    assert violation.source_shape == str(CT["EventShape-capacity"])
    assert "between 1 and 300" in violation.message


def test_results_are_sorted_and_filterable(event):
    event["name"] = ""
    event["eventStatus"] = "SoldOut"
    event["maximumAttendeeCapacity"] = 0
    result = validate(event)
    assert list(result.violations) == sorted(
        result.violations, key=lambda v: (v.focus_node, v.path or "", v.component or "")
    )
    (only,) = result.for_path(URIRef(SCHEMA.eventStatus))
    assert only.component == "InConstraintComponent"
