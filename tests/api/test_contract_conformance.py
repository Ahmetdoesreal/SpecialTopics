"""API-01: the app exposes exactly the contract's /events operations."""

from __future__ import annotations

import pytest
from campus_tickets_api import create_app
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.events.validation import slugify
from fastapi.routing import APIRoute
from openapi_schemas import openapi

EVENTS_PATHS = ("/events", "/events/{event_id}")


def contract_operations(paths):
    spec = openapi()["paths"]
    return {
        (method.upper(), path): operation["operationId"]
        for path in paths
        for method, operation in spec[path].items()
        if isinstance(operation, dict) and "operationId" in operation
    }


def app_operations():
    ops = {}
    for route in create_app().routes:
        if isinstance(route, APIRoute):
            for method in route.methods:
                ops[(method, route.path)] = route.operation_id
    return ops


def test_every_app_operation_is_in_the_contract():
    contract = contract_operations(openapi()["paths"])
    for key, operation_id in app_operations().items():
        assert contract.get(key) == operation_id, key


def test_every_contract_events_operation_is_implemented():
    assert contract_operations(EVENTS_PATHS).items() <= app_operations().items()


def test_generated_openapi_reuses_contract_operation_ids():
    generated = create_app().openapi()["paths"]
    assert generated["/events"]["post"]["operationId"] == "createEvent"
    assert set(generated["/events/{event_id}"]) == {"get", "put", "delete"}


@pytest.mark.parametrize(
    ("name", "slug"),
    [
        ("Bahar Şenliği 2027", "bahar-senligi-2027"),
        ("  İĞÜÇÖŞ ığüçöş  ", "igucos-igucos"),
        ("Café — Night!", "cafe-night"),
        ("!!!", "event"),
        ("a" * 80, "a" * 56),
        ("a" * 55 + " b", "a" * 55),
    ],
)
def test_slugify_matches_panel(name, slug):
    # Same expectations as the panel's slugify (apps/organizer-panel mock API).
    assert slugify(name) == slug
    assert len(slug) <= 56


def test_repository_returns_copies(event_input):
    repo = InMemoryEventRepository()
    event = repo.create(event_input)
    event["name"] = "changed"
    event_input["name"] = "changed too"
    assert repo.get(event["id"])["name"] == "Bahar Şenliği 2027"
    repo.list()[0]["capacity"] = 1
    assert repo.get(event["id"])["capacity"] == 300


def test_repository_rejects_unknown_status(event_input):
    repo = InMemoryEventRepository()
    event_id = repo.create(event_input)["id"]
    with pytest.raises(ValueError, match="unknown status"):
        repo.set_status(event_id, "sold")
