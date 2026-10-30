"""API-13: bearer-token roles for organizer and gate devices."""

from __future__ import annotations

import io

import pytest
from api_auth import GATE_TOKENS, ORGANIZER, bearer, gate_headers, registry
from campus_tickets_api import create_app
from campus_tickets_api.auth import (
    ENV_VAR,
    Principal,
    TokenRegistry,
    hash_token,
    main,
)
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from openapi_schemas import errors, openapi

PROBLEM = "./schemas/error.schema.json"
EVENT = {
    "name": "Spring Fest 2027",
    "starts_at": "2027-05-14T18:00:00Z",
    "ends_at": "2027-05-14T23:00:00Z",
    "capacity": 2,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 25000,
}
PUBKEY = "02" + "11" * 32


@pytest.fixture
def api() -> TestClient:
    return TestClient(create_app(tokens=registry()))


def problem(response, status, code):
    assert response.status_code == status, response.text
    assert response.headers["content-type"].startswith("application/problem+json")
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert body["code"] == code
    return body


def make_event(api) -> str:
    return api.post("/events", json=EVENT, headers=ORGANIZER).json()["id"]


# --- Who may call what ---------------------------------------------------------


def organizer_calls(event_id):
    return [
        ("post", "/events", EVENT),
        ("put", f"/events/{event_id}", EVENT),
        ("delete", f"/events/{event_id}", None),
        ("post", f"/events/{event_id}/mint", None),
        ("post", f"/tickets/{'ab' * 32}:0/assign", {"holder_pubkey": PUBKEY}),
    ]


def gate_calls(event_id):
    return [
        ("post", "/gate/challenge", {"event_id": event_id, "gate_id": "north-1"}),
        ("post", "/gate/verify", {"ticket_id": f"{'ab' * 32}:0", "gate_id": "north-1"}),
    ]


def send(api, method, path, body, headers=None):
    kwargs = {"headers": headers or {}}
    if body is not None:
        kwargs["json"] = body
    return getattr(api, method)(path, **kwargs)


def test_protected_operations_need_a_token(api):
    event_id = make_event(api)
    for method, path, body in organizer_calls(event_id) + gate_calls(event_id):
        response = send(api, method, path, body)
        problem(response, 401, "unauthorized")
        assert response.headers["www-authenticate"] == 'Bearer realm="campus-tickets"'


def test_unknown_token_is_401_invalid_token(api):
    response = api.post("/events", json=EVENT, headers=bearer("not-a-token"))
    problem(response, 401, "unauthorized")
    assert 'error="invalid_token"' in response.headers["www-authenticate"]


@pytest.mark.parametrize("scheme", ["Basic abc", "Bearer", "bearer  ", "Token x"])
def test_malformed_authorization_is_401(api, scheme):
    problem(api.post("/events", json=EVENT, headers={"Authorization": scheme}), 401, "unauthorized")


def test_gate_token_cannot_do_organizer_work(api):
    event_id = make_event(api)
    for method, path, body in organizer_calls(event_id):
        response = send(api, method, path, body, gate_headers())
        assert problem(response, 403, "role_not_allowed")["detail"].endswith("organizer role")
    assert [e["id"] for e in api.get("/events").json()] == [event_id]


def test_organizer_token_cannot_do_gate_work(api):
    event_id = make_event(api)
    for method, path, body in gate_calls(event_id):
        problem(send(api, method, path, body, ORGANIZER), 403, "role_not_allowed")


def test_each_role_reaches_its_operations(api):
    event_id = make_event(api)
    assert api.put(f"/events/{event_id}", json=EVENT, headers=ORGANIZER).status_code == 200
    challenge = api.post(
        "/gate/challenge", json={"event_id": event_id, "gate_id": "north-1"}, headers=gate_headers()
    )
    assert challenge.status_code == 201
    assert api.post(f"/events/{event_id}/mint", headers=ORGANIZER).status_code == 202


def test_public_operations_need_no_token(api):
    event_id = make_event(api)
    assert api.get("/events").status_code == 200
    assert api.get(f"/events/{event_id}").status_code == 200
    assert api.get("/tickets").status_code == 200
    assert api.get(f"/tickets/{'ab' * 32}:0").status_code == 404
    # A transfer request is judged on its own rules, not on a device token.
    response = api.post(f"/tickets/{'ab' * 32}:0/transfers", json={"to_pubkey": PUBKEY, "price": 0})
    assert response.status_code == 404


def test_a_bad_token_is_rejected_even_on_public_operations_without_effect(api):
    # Public reads ignore the header rather than failing on it.
    assert api.get("/events", headers=bearer("whatever")).status_code == 200


# --- A gate token speaks only for its gate -------------------------------------


def test_gate_challenge_for_another_gate_is_403(api):
    event_id = make_event(api)
    response = api.post(
        "/gate/challenge", json={"event_id": event_id, "gate_id": "south_2"}, headers=gate_headers()
    )
    assert "north-1" in problem(response, 403, "gate_mismatch")["detail"]
    ok = api.post(
        "/gate/challenge",
        json={"event_id": event_id, "gate_id": "south_2"},
        headers=gate_headers("south_2"),
    )
    assert ok.status_code == 201


def test_gate_verify_for_another_gate_is_403(api):
    body = {"ticket_id": f"{'ab' * 32}:0", "gate_id": "south_2"}
    problem(api.post("/gate/verify", json=body, headers=gate_headers()), 403, "gate_mismatch")


def test_validation_comes_before_the_gate_binding(api):
    response = api.post("/gate/challenge", json={"gate_id": "bad gate"}, headers=gate_headers())
    assert response.status_code == 422


# --- No open default -----------------------------------------------------------


def test_without_configured_tokens_everything_protected_is_401(monkeypatch):
    monkeypatch.delenv(ENV_VAR, raising=False)
    api = TestClient(create_app())
    problem(api.post("/events", json=EVENT, headers=ORGANIZER), 401, "unauthorized")
    assert api.get("/events").status_code == 200


def test_app_reads_tokens_from_the_environment(monkeypatch):
    monkeypatch.setenv(ENV_VAR, f"organizer:only:{hash_token('env-token')}")
    api = TestClient(create_app())
    assert api.post("/events", json=EVENT, headers=bearer("env-token")).status_code == 201
    problem(api.post("/events", json=EVENT, headers=ORGANIZER), 401, "unauthorized")


# --- Registry ------------------------------------------------------------------


def test_registry_stores_only_hashes():
    tokens = TokenRegistry.parse(f"gate:north-1:{hash_token('secret')}")
    assert tokens.authenticate("secret") == Principal("gate", "north-1")
    assert tokens.authenticate(hash_token("secret")) is None
    assert "secret" not in repr(vars(tokens))


def test_registry_parses_commas_newlines_comments_and_upper_hex():
    config = (
        f"# devices\norganizer:panel-1:{hash_token('a').upper()}\n\n"
        f" gate : north-1 : {hash_token('b')} ,gate:south_2:{hash_token('c')}"
    )
    tokens = TokenRegistry.parse(config)
    assert len(tokens) == 3
    assert tokens.authenticate("a") == Principal("organizer", "panel-1")
    assert [p.device_id for p in tokens.principals()] == ["north-1", "south_2", "panel-1"]


@pytest.mark.parametrize(
    ("config", "message"),
    [
        ("admin:x:" + "0" * 64, "unknown role"),
        ("gate:bad id:" + "0" * 64, "must be a slug"),
        ("gate:north-1:abc", "64 hex"),
        ("gate:north-1", "role:device_id:sha256"),
        (f"gate:a:{'0' * 64},gate:b:{'0' * 64}", "used twice"),
    ],
)
def test_registry_rejects_bad_entries(config, message):
    with pytest.raises(ValueError, match=message):
        TokenRegistry.parse(config)


def test_cli_new_prints_a_token_and_its_entry():
    out = io.StringIO()
    assert main(["new", "gate", "north-1"], out=out) == 0
    token_line, entry_line = out.getvalue().splitlines()
    token = token_line.removeprefix("token: ")
    assert len(token) >= 43
    entry = entry_line.removeprefix("entry: ")
    assert TokenRegistry.parse(entry).authenticate(token) == Principal("gate", "north-1")


def test_cli_new_tokens_differ():
    first, second = io.StringIO(), io.StringIO()
    main(["new", "organizer", "p"], out=first)
    main(["new", "organizer", "p"], out=second)
    assert first.getvalue() != second.getvalue()


def test_cli_check_lists_devices_without_secrets():
    out = io.StringIO()
    config = ",".join(f"gate:{g}:{hash_token(t)}" for g, t in GATE_TOKENS.items())
    assert main(["check", "--config", config], out=out) == 0
    assert out.getvalue() == "gate\tnorth-1\ngate\tsouth_2\n2 token(s)\n"


def test_cli_rejects_bad_input():
    with pytest.raises(SystemExit):
        main(["new", "gate", "bad id"], out=io.StringIO())
    with pytest.raises(SystemExit):
        main(["check", "--config", "nope"], out=io.StringIO())


# --- The app's roles are the contract's ----------------------------------------


def route_roles(route: APIRoute) -> list[str] | None:
    found = []

    def walk(dependant):
        roles = getattr(dependant.call, "roles", None)
        if roles:
            found.extend(roles)
        for sub in dependant.dependencies:
            walk(sub)

    walk(route.dependant)
    return found or None


def test_route_roles_match_contract_x_roles():
    spec = openapi()["paths"]
    for route in create_app(tokens=registry()).routes:
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods:
            operation = spec[route.path][method.lower()]
            assert route_roles(route) == operation.get("x-roles"), route.operation_id
            assert (route.openapi_extra or {}).get("x-roles") == operation.get("x-roles")


def test_generated_openapi_declares_bearer_security():
    generated = create_app(tokens=registry()).openapi()
    assert generated["components"]["securitySchemes"]["bearerAuth"]["scheme"] == "bearer"
    assert generated["paths"]["/events"]["post"]["security"] == [{"bearerAuth": []}]
    assert "security" not in generated["paths"]["/events"]["get"]
