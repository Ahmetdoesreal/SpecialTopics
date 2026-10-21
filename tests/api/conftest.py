import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

# Contract helpers (openapi_schemas, gate_v1) live in contracts/tests.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "contracts" / "tests"))

from campus_tickets_api import create_app  # noqa: E402
from campus_tickets_api.events.repository import InMemoryEventRepository  # noqa: E402


@pytest.fixture
def repo() -> InMemoryEventRepository:
    return InMemoryEventRepository()


@pytest.fixture
def client(repo) -> TestClient:
    return TestClient(create_app(repo))


@pytest.fixture
def event_input() -> dict:
    return {
        "name": "Bahar Şenliği 2027",
        "venue": "Amfi",
        "starts_at": "2027-05-14T15:00:00Z",
        "ends_at": "2027-05-14T20:00:00Z",
        "capacity": 300,
        "price": 25000,
        "currency": "TRY",
        "resale_cap": 20000,
    }
