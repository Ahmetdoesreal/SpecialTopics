"""Every example in openapi.yaml matches its schema; Event/EventInput compose correctly."""

from __future__ import annotations

from typing import Any

import pytest
from openapi_schemas import component, errors, openapi


def _media_examples() -> list[tuple[str, str, Any]]:
    """(label, schema ref, example) for every request/response media type with an example."""
    spec = openapi()
    found = []

    def visit(label: str, content: dict[str, Any]) -> None:
        for media_type, media in content.items():
            if "example" in media:
                found.append((f"{label} {media_type}", media["schema"]["$ref"], media["example"]))

    for path, item in spec["paths"].items():
        for method, operation in item.items():
            if not isinstance(operation, dict) or "responses" not in operation:
                continue
            body = operation.get("requestBody", {}).get("content", {})
            visit(f"{method.upper()} {path} request", body)
            for status, response in operation["responses"].items():
                if "content" in response:
                    visit(f"{method.upper()} {path} {status}", response["content"])
    for name, response in spec["components"]["responses"].items():
        visit(f"components/responses/{name}", response.get("content", {}))
    return found


EXAMPLES = _media_examples()


def test_examples_cover_events_and_errors():
    labels = " ".join(label for label, _, _ in EXAMPLES)
    for expected in ("POST /events request", "POST /events 201", "NotFound", "Conflict"):
        assert expected in labels


@pytest.mark.parametrize(("label", "ref", "example"), EXAMPLES, ids=[e[0] for e in EXAMPLES])
def test_example_matches_schema(label, ref, example):
    assert errors(ref, example) == [], label


@pytest.fixture
def event_example() -> dict[str, Any]:
    response = openapi()["paths"]["/events"]["post"]["responses"]["201"]
    return dict(response["content"]["application/json"]["example"])


SERVER_FIELDS = ("id", "status", "max_transfers", "mint_txid")


def test_event_accepts_the_input_fields_plus_server_fields(event_example):
    # Regression: Event used to be allOf[EventInput(additionalProperties: false), ...],
    # which rejected every event.
    assert component("Event").is_valid(event_example)


def test_event_rejects_unknown_fields(event_example):
    assert not component("Event").is_valid({**event_example, "owner": "x"})


@pytest.mark.parametrize("field", SERVER_FIELDS)
def test_event_requires_server_fields(event_example, field):
    del event_example[field]
    assert not component("Event").is_valid(event_example)


def test_event_input_is_closed_and_excludes_server_fields(event_example):
    body = {k: v for k, v in event_example.items() if k not in SERVER_FIELDS}
    assert component("EventInput").is_valid(body)
    assert not component("EventInput").is_valid({**body, "id": "x"})
    assert not component("EventInput").is_valid({**body, "unknown": 1})
    del body["venue"]
    assert component("EventInput").is_valid(body)


@pytest.mark.parametrize(
    ("field", "value"),
    [("capacity", 301), ("capacity", 0), ("price", -1), ("currency", "try"), ("name", "")],
)
def test_event_input_bounds(event_example, field, value):
    body = {k: v for k, v in event_example.items() if k not in SERVER_FIELDS}
    assert not component("EventInput").is_valid({**body, field: value})
