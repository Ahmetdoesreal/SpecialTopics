"""API-03: body size, media type, JSON depth and URL length limits."""

from __future__ import annotations

import json

import pytest
from campus_tickets_api.limits import (
    MAX_BODY_BYTES,
    MAX_JSON_DEPTH,
    MAX_TARGET_LENGTH,
    is_json_type,
    json_depth,
)
from openapi_schemas import errors

PROBLEM = "./schemas/error.schema.json"


def problem(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    assert response.headers["content-type"] == "application/problem+json"
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert (body["status"], body["code"]) == (status, code)
    return body


def padded(event_input: dict, size: int) -> bytes:
    """``event_input`` as JSON of exactly ``size`` bytes (padding in the venue)."""
    base = json.dumps({**event_input, "venue": ""}).encode()
    return json.dumps({**event_input, "venue": "x" * (size - len(base))}).encode()


# --- Body size ---------------------------------------------------------------


def test_a_body_of_exactly_the_limit_reaches_the_route(client, event_input):
    body = padded(event_input, MAX_BODY_BYTES)
    assert len(body) == MAX_BODY_BYTES
    response = client.post("/events", content=body, headers={"Content-Type": "application/json"})
    body = problem(response, 422, "validation_failed")  # the route's own check: venue too long
    assert [e["field"] for e in body["errors"]] == ["/venue"]


def test_one_byte_more_is_413_before_the_route_runs(client, event_input, repo):
    body = padded(event_input, MAX_BODY_BYTES + 1)
    response = client.post("/events", content=body, headers={"Content-Type": "application/json"})
    found = problem(response, 413, "payload_too_large")
    assert str(MAX_BODY_BYTES + 1) in found["detail"]
    assert repo.list() == []


def test_a_chunked_body_growing_past_the_limit_is_413(client):
    def chunks():
        yield b'{"name": "'
        for _ in range(MAX_BODY_BYTES // 1024 + 1):
            yield b"x" * 1024
        yield b'"}'

    response = client.post(
        "/events", content=chunks(), headers={"Content-Type": "application/json"}
    )
    problem(response, 413, "payload_too_large")


def test_the_limit_applies_to_every_body_route(client):
    big = b"[" + b"0," * MAX_BODY_BYTES + b"0]"
    for path in ("/events/x", "/tickets/x:0/transfers", "/transfers/x/psbt", "/gate/challenge"):
        method = "PUT" if path == "/events/x" else "POST"
        response = client.request(
            method, path, content=big, headers={"Content-Type": "application/json"}
        )
        problem(response, 413, "payload_too_large")


# --- Media type --------------------------------------------------------------


@pytest.mark.parametrize(
    "content_type",
    [
        "text/plain",
        "text/plain;charset=UTF-8",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
        "application/jsonx",
        "json",
    ],
)
def test_a_body_not_declared_json_is_415(client, event_input, content_type):
    response = client.post(
        "/events", content=json.dumps(event_input), headers={"Content-Type": content_type}
    )
    body = problem(response, 415, "unsupported_media_type")
    assert response.headers["accept-post"] == "application/json"
    assert content_type.split(";")[0] in body["detail"]


def test_a_body_without_content_type_is_415(client, event_input):
    response = client.post("/events", content=json.dumps(event_input), headers={"Content-Type": ""})
    problem(response, 415, "unsupported_media_type")


@pytest.mark.parametrize(
    "content_type",
    [
        "application/json",
        "application/json; charset=utf-8",
        "APPLICATION/JSON",
        "application/merge-patch+json",
    ],
)
def test_json_types_are_accepted(client, event_input, content_type):
    response = client.post(
        "/events", content=json.dumps(event_input), headers={"Content-Type": content_type}
    )
    assert response.status_code == 201, response.text


def test_operations_without_a_body_need_no_content_type(client, event_input):
    event = client.post("/events", json=event_input).json()
    response = client.post(f"/events/{event['id']}/mint", content=b"", headers={"Content-Type": ""})
    assert response.status_code == 202, response.text


def test_media_type_names(client):
    assert is_json_type("application/ld+json")
    assert is_json_type(" Application/JSON ; charset=utf-8")
    assert not is_json_type("text/json")
    assert not is_json_type("application/json-seq")
    assert not is_json_type("")


# --- JSON depth --------------------------------------------------------------


def nested(depth: int) -> bytes:
    return b"[" * depth + b"]" * depth


def test_json_nested_to_the_limit_reaches_the_route(client):
    response = client.post(
        "/events", content=nested(MAX_JSON_DEPTH), headers={"Content-Type": "application/json"}
    )
    body = problem(response, 422, "validation_failed")
    assert body["errors"][0]["code"] == "invalid_body"  # the route: not an object


def test_one_level_deeper_is_too_deep(client):
    response = client.post(
        "/events", content=nested(MAX_JSON_DEPTH + 1), headers={"Content-Type": "application/json"}
    )
    body = problem(response, 422, "validation_failed")
    assert body["errors"] == [
        {"field": "", "code": "too_deep", "message": body["errors"][0]["message"]}
    ]


def test_very_deep_json_is_a_422_not_a_parser_failure(client):
    deep = nested(20_000)
    response = client.post("/events", content=deep, headers={"Content-Type": "application/json"})
    problem(response, 422, "validation_failed")


@pytest.mark.parametrize(
    ("text", "depth"),
    [
        ("{}", 1),
        ('{"a": [1, {"b": []}]}', 4),
        ('"[[[[["', 0),
        ('{"a": "\\"[[[["}', 1),
        ('["\\\\", ["x"]]', 2),
        ('{"name": "Şenlik {[}"}', 1),
        ("", 0),
    ],
)
def test_json_depth_ignores_brackets_in_strings(text, depth):
    assert json_depth(text.encode()) == depth


# --- URL length --------------------------------------------------------------


def test_a_url_at_the_limit_is_served_and_one_byte_more_is_414(client):
    path = "/events/"
    filler = MAX_TARGET_LENGTH - len(path)
    ok = client.get(path + "x" * filler)
    assert ok.status_code == 404  # served: no such event
    too_long = client.get(path + "x" * (filler + 1))
    problem(too_long, 414, "uri_too_long")


def test_the_query_counts_toward_the_url_length(client):
    query = "a=" + "b" * MAX_TARGET_LENGTH
    problem(client.get(f"/tickets?{query}"), 414, "uri_too_long")
