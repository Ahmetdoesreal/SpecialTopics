"""API-03: one error code, one HTTP status, everywhere.

The catalog (``problems.ERROR_CODES``) is checked three ways: against every code
the source can raise, against the table in contracts/README.md, and against the
answers to a set of bad requests covering each kind of failure.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api import create_app, problems
from campus_tickets_api.events.repository import InMemoryEventRepository
from fastapi.testclient import TestClient
from openapi_schemas import errors

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "services/api/src/campus_tickets_api"
README = ROOT / "contracts/README.md"
PROBLEM = "./schemas/error.schema.json"
# Helpers that raise a problem with a fixed status: name -> (status, index of the code argument).
RAISERS = {"conflict": (409, 0), "forbidden": (403, 0)}


def raised_codes() -> set[tuple[str, int, str]]:
    """(code, status, where) for every literal code the API source raises."""
    found = set()
    for path in SOURCE.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            where = f"{path.relative_to(SOURCE)}:{node.lineno}"
            if name == "ProblemError" and len(node.args) >= 2:
                status, code = node.args[0], node.args[1]
                if isinstance(status, ast.Constant) and isinstance(code, ast.Constant):
                    found.add((code.value, status.value, where))
            elif name in RAISERS:
                status, index = RAISERS[name]
                code = node.args[index] if len(node.args) > index else None
                if isinstance(code, ast.Constant):
                    found.add((code.value, status, where))
                elif isinstance(code, ast.Name):
                    # A code picked at run time (the reissue status map): its literal values.
                    for value in _assigned_strings(tree, code.id):
                        found.add((value, status, where))
    return found


def _assigned_strings(tree: ast.AST, name: str) -> set[str]:
    values = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == name for t in node.targets
        ):
            for sub in ast.walk(node.value):
                if isinstance(sub, ast.Dict):
                    values |= {v.value for v in sub.values if isinstance(v, ast.Constant)}
    return values


def test_the_source_raises_codes_with_their_catalog_status():
    found = raised_codes()
    assert len({code for code, _, _ in found}) > 20
    for code, status, where in found:
        assert problems.ERROR_CODES.get(code) == status, f"{code} ({status}) at {where}"


def test_the_framework_codes_are_in_the_catalog():
    for status, (code, _title) in problems._HTTP_CODES.items():
        assert problems.ERROR_CODES[code] == status


def test_every_catalog_code_is_raised_somewhere():
    raised = {code for code, _, _ in raised_codes()}
    framework = {code for code, _ in problems._HTTP_CODES.values()}
    middleware = {"payload_too_large", "uri_too_long", "unsupported_media_type", "internal_error"}
    unused = set(problems.ERROR_CODES) - raised - framework - middleware
    assert unused == set()


def test_codes_are_snake_case_and_statuses_are_errors():
    for code, status in problems.ERROR_CODES.items():
        assert re.fullmatch(r"[a-z][a-z0-9_]{1,63}", code)
        assert 400 <= status <= 599


def readme_codes() -> dict[str, int]:
    table = README.read_text(encoding="utf-8").split("## Hata kodları (API-03)", 1)[1]
    codes = {}
    for line in table.splitlines():
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) == 3 and cells[0].isdigit():
            for code in re.findall(r"`([a-z_]+)`", cells[1]):
                codes[code] = int(cells[0])
    return codes


def test_the_contract_readme_lists_the_same_codes_and_statuses():
    assert readme_codes() == problems.ERROR_CODES


# --- What the running API answers -------------------------------------------


@pytest.fixture
def api() -> TestClient:
    return TestClient(create_app(InMemoryEventRepository()), raise_server_exceptions=False)


EVENT = {
    "name": "Bahar",
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "capacity": 10,
    "price": 100,
    "currency": "TRY",
    "resale_cap": 100,
}
TICKET = f"{'ab' * 32}:0"
JSON = {"Content-Type": "application/json"}

BAD_REQUESTS = [
    ("GET", "/nowhere", {}, None, 404),
    ("GET", "/events/no-such-event", {}, None, 404),
    ("GET", f"/tickets/{TICKET}", {}, None, 404),
    ("PATCH", "/events", {}, None, 405),
    ("GET", f"/tickets/{TICKET}", {"Accept": "image/png"}, None, 406),
    ("POST", "/events", {}, EVENT, 401),
    ("POST", "/events", {"Authorization": "Bearer wrong"}, EVENT, 401),
    ("POST", "/events", gate_headers(), EVENT, 403),
    ("POST", "/gate/challenge", ORGANIZER, {"event_id": "e", "gate_id": "north-1"}, 403),
    ("POST", "/gate/challenge", gate_headers(), {"event_id": "e", "gate_id": "south_2"}, 403),
    ("POST", "/events", ORGANIZER, {**EVENT, "capacity": 0}, 422),
    ("POST", "/events", {**ORGANIZER, **JSON}, b"{not json", 422),
    ("POST", "/events", {**ORGANIZER, "Content-Type": "text/plain"}, b"{}", 415),
    ("POST", "/events", {**ORGANIZER, **JSON}, b"[" * 40 + b"]" * 40, 422),
    ("POST", "/events", {**ORGANIZER, **JSON}, b"[" + b"1," * 40_000 + b"1]", 413),
    ("GET", "/events?" + "a" * 3000, {}, None, 414),
    ("GET", "/tickets?limit=0", {}, None, 422),
    ("GET", "/tickets?cursor=%21", {}, None, 422),
    ("GET", "/transfers", {}, None, 401),
    ("GET", "/transfers?status=nope", ORGANIZER, None, 422),
    ("POST", f"/tickets/{TICKET}/assign", ORGANIZER, {"holder_pubkey": "02" + "ab" * 32}, 404),
    ("POST", "/transfers/00000000-0000-4000-8000-000000000000/psbt", JSON, {"psbt": "x"}, 404),
]


def send(api, method, path, headers, body):
    if isinstance(body, bytes):
        return api.request(method, path, headers=headers, content=body)
    if body is None:
        return api.request(method, path, headers=headers)
    return api.request(method, path, headers=headers, json=body)


@pytest.mark.parametrize(("method", "path", "headers", "body", "status"), BAD_REQUESTS)
def test_every_failure_is_a_catalogued_problem(api, method, path, headers, body, status):
    response = send(api, method, path, headers, body)
    assert response.status_code == status, response.text
    assert response.headers["content-type"] == "application/problem+json"
    problem = response.json()
    assert errors(PROBLEM, problem) == []
    assert problem["status"] == status
    assert problems.ERROR_CODES[problem["code"]] == status
    assert problem["type"].startswith("/problems/")


def test_a_code_always_has_the_same_title_and_type(api):
    seen: dict[str, tuple[str, str]] = {}
    for method, path, headers, body, _ in BAD_REQUESTS:
        problem = send(api, method, path, headers, body).json()
        pair = (problem["title"], problem["type"])
        assert seen.setdefault(problem["code"], pair) == pair, problem["code"]


def test_method_not_allowed_names_the_allowed_methods(api):
    response = api.request("PATCH", "/events")
    assert set(response.headers["allow"].replace(" ", "").split(",")) == {"GET", "POST"}


def test_an_unexpected_failure_is_a_500_problem_without_internals():
    class Broken(InMemoryEventRepository):
        def list(self):
            raise RuntimeError("secret connection string postgres://u:p@db")

    api = TestClient(create_app(Broken()), raise_server_exceptions=False)
    response = api.get("/events")
    assert response.status_code == 500
    assert response.headers["content-type"] == "application/problem+json"
    assert response.json() == {
        "type": "/problems/internal-error",
        "title": "Internal server error",
        "status": 500,
        "code": "internal_error",
    }
    assert "secret" not in response.text
