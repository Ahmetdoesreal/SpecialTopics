"""DATA-13: regtest integration tests really run in CI.

A test that uses the ``regtest`` fixture skips itself without bitcoind, so a
CI job without the binary would pass silently. These checks keep that from
happening: every such test carries the ``regtest`` marker (the CI step
``-m regtest`` selects and counts them), and every suite that has one installs
bitcoind in .github/workflows/ci.yml and refuses skipped regtest tests.
"""

from __future__ import annotations

import ast
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"


def _is_regtest_mark(node: ast.AST) -> bool:
    target = node.func if isinstance(node, ast.Call) else node
    return isinstance(target, ast.Attribute) and target.attr == "regtest"


def _module_marked(tree: ast.Module) -> bool:
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "pytestmark" for t in node.targets
        ):
            values = (
                node.value.elts if isinstance(node.value, ast.List | ast.Tuple) else [node.value]
            )
            if any(_is_regtest_mark(v) for v in values):
                return True
    return False


def regtest_tests() -> dict[str, list[tuple[str, bool]]]:
    """suite dir -> [(test name, marked)] for every test using the regtest fixture."""
    found: dict[str, list[tuple[str, bool]]] = {}
    for path in sorted((ROOT / "tests").rglob("test_*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        module = _module_marked(tree)
        for node in ast.walk(tree):
            if not isinstance(node, ast.FunctionDef) or not node.name.startswith("test"):
                continue
            if "regtest" not in [a.arg for a in node.args.args]:
                continue
            marked = module or any(_is_regtest_mark(d) for d in node.decorator_list)
            suite = path.relative_to(ROOT).parts[:2]
            found.setdefault("/".join(suite), []).append((f"{path.name}::{node.name}", marked))
    return found


def matrix() -> list[dict]:
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    return workflow["jobs"]["pytest"]["strategy"]["matrix"]["include"]


def test_there_are_regtest_tests_in_several_suites():
    assert {"tests/chain", "tests/api", "tests/data"} <= set(regtest_tests())


def test_every_test_using_a_node_is_marked_regtest():
    unmarked = [name for tests in regtest_tests().values() for name, marked in tests if not marked]
    assert unmarked == []


def test_every_suite_with_regtest_tests_gets_bitcoind_in_ci():
    with_node = {entry["path"] for entry in matrix() if entry.get("bitcoind")}
    assert set(regtest_tests()) <= with_node


def test_ci_fails_on_skipped_or_missing_regtest_tests():
    steps = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]["pytest"]["steps"]
    (check,) = [s for s in steps if s.get("name") == "No regtest test was skipped"]
    assert check["if"] == "matrix.bitcoind"
    assert "-m regtest" in check["run"]
    assert '! grep -q "SKIPPED"' in check["run"]
    assert "passed" in check["run"]  # a suite whose regtest tests all vanished fails too
    (install,) = [s for s in steps if str(s.get("name", "")).startswith("Install Bitcoin Core")]
    assert "sha256sum -c" in install["run"]


def test_the_scan_sees_markers_both_ways(tmp_path):
    marked_module = ast.parse("import pytest\npytestmark = [pytest.mark.regtest]\n")
    assert _module_marked(marked_module)
    plain = ast.parse("import pytest\npytestmark = pytest.mark.filterwarnings('x')\n")
    assert not _module_marked(plain)
    assert _is_regtest_mark(ast.parse("pytest.mark.regtest", mode="eval").body)
