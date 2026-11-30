import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from hypothesis import HealthCheck, settings

# Contract helpers (openapi_schemas, gate_v1) live in contracts/tests.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "contracts" / "tests"))

from api_auth import CONFIG, ORGANIZER  # noqa: E402
from campus_tickets_api import create_app  # noqa: E402
from campus_tickets_api.auth import ENV_VAR  # noqa: E402
from campus_tickets_api.events.repository import InMemoryEventRepository  # noqa: E402

# API-09 property tests. "default": a fixed number of random examples, no deadline
# (TestClient calls vary in speed). "ci": the same examples on every run, no example
# database, so a red build is reproducible. "thorough": many more, for a local hunt.
_COMMON = {"deadline": None, "suppress_health_check": [HealthCheck.too_slow]}
settings.register_profile("default", max_examples=60, **_COMMON)
settings.register_profile("ci", max_examples=60, derandomize=True, database=None, **_COMMON)
settings.register_profile("thorough", max_examples=1000, **_COMMON)
settings.load_profile(
    os.environ.get("HYPOTHESIS_PROFILE", "ci" if os.environ.get("CI") else "default")
)


def pytest_configure(config):
    config.addinivalue_line("markers", "regtest: needs a local bitcoind regtest node")
    # rdflib's JSON-LD parser (events as JSON-LD since API-02) uses a deprecated class.
    config.addinivalue_line(
        "filterwarnings", "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
    )


@pytest.fixture(autouse=True)
def device_tokens(monkeypatch):
    """Apps built without ``tokens=`` read these from the environment (API-13)."""
    monkeypatch.setenv(ENV_VAR, CONFIG)
    # Apps built without ``chain=`` use the MockChain unless a node is configured (API-05).
    monkeypatch.delenv("BITCOIND_RPC_URL", raising=False)


@pytest.fixture
def repo() -> InMemoryEventRepository:
    return InMemoryEventRepository()


@pytest.fixture
def client(repo) -> TestClient:
    return TestClient(create_app(repo), headers=ORGANIZER)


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


@pytest.fixture(scope="module")
def regtest(tmp_path_factory):
    """A funded regtest node (tests/chain/regtest.py); skipped without bitcoind."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "chain"))
    from regtest import RegtestNode, find_bitcoind

    binary = find_bitcoind()
    if binary is None:
        pytest.skip("bitcoind not found (set BITCOIND or install Bitcoin Core 29.0)")
    node = RegtestNode(binary, tmp_path_factory.mktemp("bitcoind-api"))
    try:
        node.wait_ready()
        node.call("createwallet", "miner")
        node.call("generatetoaddress", 101, node.call("getnewaddress", wallet="miner"))
        yield node
    finally:
        node.stop()
