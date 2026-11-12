"""API-01: /events CRUD against the in-memory repository, checked with the contract."""

from __future__ import annotations

import pytest
from openapi_schemas import component, errors, openapi

PROBLEM = "./schemas/error.schema.json"


def assert_event(body):
    assert errors("#/components/schemas/Event", body) == []


def assert_problem(response, status, code):
    assert response.status_code == status
    assert response.headers["content-type"] == "application/problem+json"
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert body["status"] == status
    assert body["code"] == code
    return body


def test_create_returns_contract_event_with_location(client, event_input):
    response = client.post("/events", json=event_input)
    assert response.status_code == 201
    event = response.json()
    assert_event(event)
    assert event == {
        **event_input,
        "id": "bahar-senligi-2027",
        "status": "draft",
        "max_transfers": 3,
        "mint_txid": None,
    }
    assert response.headers["location"] == "/events/bahar-senligi-2027"
    assert client.get(response.headers["location"]).json() == event


def test_contract_example_request_yields_contract_example_response(client):
    operation = openapi()["paths"]["/events"]["post"]
    request = operation["requestBody"]["content"]["application/json"]["example"]
    expected = operation["responses"]["201"]["content"]["application/json"]["example"]
    response = client.post("/events", json=request)
    assert response.status_code == 201
    assert response.json() == expected
    got = client.get(f"/events/{expected['id']}")
    assert (
        got.json()
        == openapi()["paths"]["/events/{event_id}"]["get"]["responses"]["200"]["content"][
            "application/json"
        ]["example"]
    )


def test_venue_is_optional_and_omitted_when_absent(client, event_input):
    del event_input["venue"]
    event = client.post("/events", json=event_input).json()
    assert "venue" not in event
    assert_event(event)


def test_same_name_gets_numbered_ids(client, event_input):
    ids = [client.post("/events", json=event_input).json()["id"] for _ in range(3)]
    assert ids == ["bahar-senligi-2027", "bahar-senligi-2027-2", "bahar-senligi-2027-3"]


def test_list_is_sorted_by_start_instant_then_id(client, event_input):
    assert client.get("/events").json() == []
    late = {**event_input, "name": "B late", "starts_at": "2027-05-14T16:00:00Z"}
    # 18:30+03:00 is 15:30Z: earlier than "late" even though it sorts later as text.
    offset = {**event_input, "name": "C offset", "starts_at": "2027-05-14T18:30:00+03:00"}
    tie = {**event_input, "name": "A tie", "starts_at": "2027-05-14T15:30:00Z"}
    for body in (late, offset, tie):
        assert client.post("/events", json=body).status_code == 201
    listed = client.get("/events").json()
    assert [e["id"] for e in listed] == ["a-tie", "c-offset", "b-late"]
    for event in listed:
        assert_event(event)


def test_replace_keeps_id_and_server_fields(client, event_input):
    created = client.post("/events", json=event_input).json()
    changed = {**event_input, "name": "Yeni Ad", "capacity": 120}
    del changed["venue"]
    response = client.put(f"/events/{created['id']}", json=changed)
    assert response.status_code == 200
    replaced = response.json()
    assert_event(replaced)
    assert replaced["id"] == created["id"]
    assert replaced["name"] == "Yeni Ad" and replaced["capacity"] == 120
    assert "venue" not in replaced
    assert client.get(f"/events/{created['id']}").json() == replaced


def test_replace_rejects_server_fields_in_body(client, event_input):
    created = client.post("/events", json=event_input).json()
    body = assert_problem(
        client.put(f"/events/{created['id']}", json=created), 422, "validation_failed"
    )
    assert {e["field"] for e in body["errors"]} == {
        "/id",
        "/status",
        "/max_transfers",
        "/mint_txid",
    }


def test_delete_then_gone(client, event_input):
    event_id = client.post("/events", json=event_input).json()["id"]
    response = client.delete(f"/events/{event_id}")
    assert response.status_code == 204
    assert response.content == b""
    assert_problem(client.get(f"/events/{event_id}"), 404, "not_found")
    assert_problem(client.delete(f"/events/{event_id}"), 404, "not_found")


@pytest.mark.parametrize("method", ["get", "delete"])
@pytest.mark.parametrize("event_id", ["missing", "not a slug!", "x" * 65])
def test_unknown_or_malformed_ids_are_404(client, method, event_id):
    body = assert_problem(getattr(client, method)(f"/events/{event_id}"), 404, "not_found")
    assert event_id in body["detail"]


def test_replace_missing_is_404_even_with_invalid_body(client):
    assert_problem(client.put("/events/missing", json={}), 404, "not_found")


@pytest.mark.parametrize("status", ["minting", "minted", "finished"])
def test_only_draft_events_change(client, repo, event_input, status):
    event_id = client.post("/events", json=event_input).json()["id"]
    repo.set_status(event_id, status, mint_txid="ab" * 32 if status != "minting" else None)
    body = assert_problem(
        client.put(f"/events/{event_id}", json=event_input), 409, "event_not_editable"
    )
    assert status in body["detail"]
    assert_problem(client.delete(f"/events/{event_id}"), 409, "event_not_editable")
    event = client.get(f"/events/{event_id}").json()
    assert_event(event)
    assert event["status"] == status


def test_unsupported_method_is_problem_json(client):
    response = client.patch("/events")
    assert_problem(response, 405, "method_not_allowed")
    assert "GET" in response.headers["allow"]


def test_unknown_path_is_problem_json(client):
    assert_problem(client.get("/nope"), 404, "not_found")


def test_responses_validate_with_the_component_validator(client, event_input):
    # Guards the helper itself: a valid event passes, a tampered one fails.
    event = client.post("/events", json=event_input).json()
    assert component("Event").is_valid(event)
    assert not component("Event").is_valid({**event, "status": "sold"})


def test_list_omits_an_absent_venue_instead_of_null(client, event_input):
    del event_input["venue"]
    client.post("/events", json=event_input)
    (listed,) = client.get("/events").json()
    assert "venue" not in listed
    assert errors("#/components/schemas/Event", listed) == []
