"""DATA-14: docker/release.py, the checks and names of the tagged release pipeline."""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("release", ROOT / "docker" / "release.py")
release = importlib.util.module_from_spec(spec)
sys.modules["release"] = release
spec.loader.exec_module(release)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A copy of every manifest the release checks, at version 1.4.2."""
    for path in release.PYPROJECTS:
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('[project]\nname = "x"\nversion = "1.4.2"\n')
    for path in release.PACKAGES:
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"name": "x", "version": "1.4.2"}))
    return tmp_path


def test_the_repository_agrees_on_one_version():
    version = release.project_version()
    assert release.check_tag(f"v{version}") == version
    # Every manifest in the repository is checked, none forgotten.
    found = {
        str(p.relative_to(ROOT))
        for p in [*ROOT.glob("pyproject.toml"), *ROOT.glob("*/*/pyproject.toml")]
        if ".venv" not in p.parts
    } | {
        str(p.relative_to(ROOT))
        for p in [*ROOT.glob("package.json"), *ROOT.glob("*/*/package.json")]
        if "node_modules" not in p.parts
    }
    assert found == set(release.PYPROJECTS) | set(release.PACKAGES)


def test_a_tag_must_match_every_manifest(repo):
    assert release.check_tag("v1.4.2", repo) == "1.4.2"
    with pytest.raises(release.ReleaseError, match="manifests say 1.4.2"):
        release.check_tag("v1.4.3", repo)
    (repo / "apps/wallet/package.json").write_text(json.dumps({"version": "1.5.0"}))
    with pytest.raises(release.ReleaseError, match="apps/wallet/package.json=1.5.0"):
        release.check_tag("v1.4.2", repo)
    (repo / "services/api/pyproject.toml").write_text('[project]\nname = "x"\n')
    with pytest.raises(release.ReleaseError, match="no version in: services/api/pyproject.toml"):
        release.project_version(repo)


@pytest.mark.parametrize("tag", ["1.4.2", "v1.4", "v1.4.2-rc1", "v01.4.2", "release-1", "v1.4.2 "])
def test_only_plain_release_tags(repo, tag):
    with pytest.raises(release.ReleaseError, match="not a release tag"):
        release.check_tag(tag, repo)


def test_image_tags_are_exact_and_minor_never_latest():
    tags = release.image_tags("1.4.2", "ghcr.io/club/campus-tickets")
    assert tags == {
        "api": ["ghcr.io/club/campus-tickets/api:1.4.2", "ghcr.io/club/campus-tickets/api:1.4"],
        "bitcoind": [
            "ghcr.io/club/campus-tickets/bitcoind:1.4.2",
            "ghcr.io/club/campus-tickets/bitcoind:1.4",
        ],
    }
    assert not any(t.endswith(":latest") for ts in tags.values() for t in ts)
    with pytest.raises(release.ReleaseError):
        release.image_tags("1.4", "ghcr.io/club/campus-tickets")
    with pytest.raises(release.ReleaseError):
        release.image_tags("1.4.2", "GHCR.io/Club")


def test_notes_group_commits_by_task_in_first_seen_order():
    notes = release.release_notes(
        "v1.4.2",
        [
            "feat(gate): [GATE-09] sync queue",
            "fix(api): [API-12] earliest entry",
            "test(gate): [GATE-09] outages",
            "Merge branch 'x'",
        ],
        "v1.4.1",
    )
    assert notes.splitlines() == [
        "## Campus Tickets v1.4.2",
        "",
        "4 commits (since v1.4.1).",
        "",
        "### GATE-09",
        "",
        "- feat(gate): sync queue",
        "- test(gate): outages",
        "",
        "### API-12",
        "",
        "- fix(api): earliest entry",
        "",
        "### Other",
        "",
        "- Merge branch 'x'",
    ]


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_notes_read_the_commits_since_the_previous_tag(tmp_path):
    def git(*args):
        subprocess.run(["git", *args], cwd=tmp_path, check=True, capture_output=True)

    git("init", "-q")
    git("config", "user.email", "test@example.invalid")
    git("config", "user.name", "Test")
    for n, subject in enumerate(
        [
            "chore(infra): [INFRA-00] start",
            "feat(data): [DATA-14] setup",
            "docs(data): [DATA-14] readme",
        ]
    ):
        (tmp_path / f"f{n}").write_text(str(n))
        git("add", f"f{n}")
        git("commit", "-q", "-m", subject)
        if n == 0:
            git("tag", "v0.1.0")
    git("tag", "v0.2.0")
    notes = release.notes_for("v0.2.0", tmp_path)
    assert "2 commits (since v0.1.0)." in notes
    assert "### DATA-14" in notes and "INFRA-00" not in notes
    assert "1 commits (first release)." in release.notes_for("v0.1.0", tmp_path)
    with pytest.raises(release.ReleaseError, match="no tag v0.3.0"):
        release.notes_for("v0.3.0", tmp_path)


def test_command_line(capsys):
    assert release.main(["version"]) == 0
    version = capsys.readouterr().out.strip()
    assert release.main(["check-tag", f"v{version}"]) == 0
    assert release.main(["check-tag", "v999.0.0"]) == 1
    assert "bump them first" in capsys.readouterr().err
    assert release.main(["tags", version, "ghcr.io/club/campus-tickets"]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].split() == [
        "api",
        f"ghcr.io/club/campus-tickets/api:{version}",
        f"ghcr.io/club/campus-tickets/api:{version.rsplit('.', 1)[0]}",
    ]
    assert release.main(["nonsense"]) == 2


WORKFLOWS = ROOT / ".github" / "workflows"


def workflow(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text())


def test_the_release_pipeline_is_gated_on_ci_and_e2e():
    release_flow = workflow("release.yml")
    # PyYAML reads the "on" key as True.
    assert release_flow[True] == {"push": {"tags": ["v*.*.*"]}}
    jobs = release_flow["jobs"]
    assert "check-tag" in jobs["verify"]["steps"][1]["run"]
    assert jobs["ci"]["uses"] == "./.github/workflows/ci.yml"
    assert jobs["gate-e2e"]["uses"] == "./.github/workflows/gate-e2e.yml"
    assert set(jobs["images"]["needs"]) == {"verify", "ci", "gate-e2e"}
    assert jobs["images"]["permissions"] == {"contents": "read", "packages": "write"}
    assert jobs["release"]["needs"] == ["verify", "images"]
    assert release_flow["permissions"] == {"contents": "read"}
    for reused in ("ci.yml", "gate-e2e.yml"):
        assert "workflow_call" in workflow(reused)[True], reused


def test_every_action_is_pinned_to_a_commit():
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for line in path.read_text().splitlines():
            match = re.search(r"uses:\s*([^\s#]+)", line)
            if not match or match[1].startswith("./"):
                continue
            assert re.fullmatch(r"[\w.-]+/[\w.-]+@[0-9a-f]{40}", match[1]), (
                f"{path.name}: {line.strip()}"
            )
