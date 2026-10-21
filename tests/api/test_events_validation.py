"""API-01: request validation codes (same pointers/codes as the panel mock API)."""

from __future__ import annotations

import pytest
from openapi_schemas import errors

PROBLEM = "./schemas/error.schema.json"


def field_errors(client, body, method="post", path="/events"):
    response = getattr(client, method)(path, json=body)
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    problem = response.json()
    assert errors(PROBLEM, problem) == []
    assert problem["code"] == "validation_failed"
    assert problem["type"] == "/problems/validation"
    return {e["field"]: e["code"] for e in problem["errors"]}


@pytest.mark.parametrize(
    ("field", "value", "code"),
    [
        ("name", "", "invalid"),
        ("name", "x" * 201, "invalid"),
        ("name", 5, "invalid"),
        ("venue", "x" * 201, "invalid"),
        ("venue", None, "invalid"),
        ("starts_at", "2027-05-14 15:00:00Z", "invalid_date_time"),
        ("starts_at", "2027-05-14T15:00:00", "invalid_date_time"),
        ("starts_at", "2027-02-30T15:00:00Z", "invalid_date_time"),
        ("ends_at", 1810317600, "invalid_date_time"),
        ("capacity", 0, "out_of_range"),
        ("capacity", 301, "out_of_range"),
        ("capacity", "300", "out_of_range"),
        ("capacity", 1.5, "out_of_range"),
        ("capacity", True, "out_of_range"),
        ("price", -1, "invalid_money"),
        ("price", 250.5, "invalid_money"),
        ("price", "25000", "invalid_money"),
        ("price", 2**53, "invalid_money"),
        ("resale_cap", False, "invalid_money"),
        ("currency", "try", "invalid_currency"),
        ("currency", "TRYY", "invalid_currency"),
        ("currency", None, "invalid_currency"),
    ],
)
def test_invalid_field(client, event_input, field, value, code):
    assert field_errors(client, {**event_input, field: value}) == {f"/{field}": code}


def test_all_required_fields_reported(client):
    assert field_errors(client, {}) == {
        f"/{key}": "required"
        for key in ("name", "starts_at", "ends_at", "capacity", "price", "currency", "resale_cap")
    }


def test_unknown_fields_rejected(client, event_input):
    assert field_errors(client, {**event_input, "owner": "x"}) == {"/owner": "unknown_field"}


@pytest.mark.parametrize("ends_at", ["2027-05-14T15:00:00Z", "2027-05-14T14:59:59Z"])
def test_end_must_be_after_start(client, event_input, ends_at):
    assert field_errors(client, {**event_input, "ends_at": ends_at}) == {
        "/ends_at": "ends_before_start"
    }


def test_end_compares_instants_across_offsets(client, event_input):
    # 17:00+03:00 == 14:00Z, before a 15:00Z start.
    body = {**event_input, "ends_at": "2027-05-14T17:00:00+03:00"}
    assert field_errors(client, body) == {"/ends_at": "ends_before_start"}
    body["ends_at"] = "2027-05-14T19:00:00+03:00"
    assert client.post("/events", json=body).status_code == 201


def test_resale_cap_must_not_exceed_price(client, event_input):
    body = {**event_input, "price": 100, "resale_cap": 101}
    assert field_errors(client, body) == {"/resale_cap": "resale_cap_exceeds_price"}
    body["resale_cap"] = 100
    assert client.post("/events", json=body).status_code == 201


@pytest.mark.parametrize("body", [[], "event", 3, None])
def test_body_must_be_an_object(client, body):
    assert field_errors(client, body) == {"": "invalid_body"}


def test_malformed_json(client):
    response = client.post("/events", content=b"{bad", headers={"content-type": "application/json"})
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    assert response.json()["errors"] == [
        {"field": "", "code": "invalid_json", "message": "Body is not valid JSON"}
    ]


def test_put_uses_the_same_validation(client, event_input):
    event_id = client.post("/events", json=event_input).json()["id"]
    body = {**event_input, "price": 100, "resale_cap": 101}
    assert field_errors(client, body, "put", f"/events/{event_id}") == {
        "/resale_cap": "resale_cap_exceeds_price"
    }


def test_invalid_requests_store_nothing(client, event_input):
    field_errors(client, {**event_input, "capacity": 0})
    assert client.get("/events").json() == []
