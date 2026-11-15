import sys
from pathlib import Path

import pytest


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "stack: needs the docker compose stack (CAMPUS_TICKETS_STACK=1)"
    )
    config.addinivalue_line("markers", "regtest: needs a local bitcoind regtest node")


@pytest.fixture(scope="module")
def regtest(tmp_path_factory):
    """A funded regtest node (tests/chain/regtest.py); skipped without bitcoind."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "chain"))
    from regtest import RegtestNode, find_bitcoind

    binary = find_bitcoind()
    if binary is None:
        pytest.skip("bitcoind not found (set BITCOIND or install Bitcoin Core 29.0)")
    node = RegtestNode(binary, tmp_path_factory.mktemp("bitcoind-data"))
    try:
        node.wait_ready()
        node.call("createwallet", "miner")
        node.call("generatetoaddress", 101, node.call("getnewaddress", wallet="miner"))
        yield node
    finally:
        node.stop()
