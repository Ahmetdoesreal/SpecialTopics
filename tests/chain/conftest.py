import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from regtest import RegtestNode, find_bitcoind  # noqa: E402


def pytest_configure(config):
    config.addinivalue_line("markers", "regtest: needs a local bitcoind regtest node")


@pytest.fixture(scope="session")
def regtest(tmp_path_factory):
    """A funded regtest node with a 'miner' wallet; skipped if bitcoind is unavailable."""
    binary = find_bitcoind()
    if binary is None:
        pytest.skip("bitcoind not found (set BITCOIND or install Bitcoin Core 29.0)")
    node = RegtestNode(binary, tmp_path_factory.mktemp("bitcoind"))
    try:
        node.wait_ready()
        node.call("createwallet", "miner")
        address = node.call("getnewaddress", wallet="miner")
        node.call("generatetoaddress", 101, address)
        yield node
    finally:
        node.stop()
