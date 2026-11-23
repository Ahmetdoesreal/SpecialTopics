"""CHAIN-09: the bitcoinjs tests run node with the repository's npm packages, so the
chain suite's CI job must install them (a runner has node but no node_modules)."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


def test_chain_suite_installs_node_packages_in_ci():
    workflow = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())
    job = workflow["jobs"]["pytest"]
    (chain,) = [m for m in job["strategy"]["matrix"]["include"] if m["suite"] == "chain"]
    assert chain.get("node") is True
    steps = job["steps"]
    pytest_step = next(i for i, s in enumerate(steps) if s.get("name", "").startswith("pytest"))
    setup = [i for i, s in enumerate(steps) if "setup-node" in s.get("uses", "")]
    install = [i for i, s in enumerate(steps) if "npm ci" in s.get("run", "")]
    assert setup and install and max(setup + install) < pytest_step
    assert all(steps[i].get("if") == "matrix.node" for i in setup + install)
