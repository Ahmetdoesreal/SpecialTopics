"""Release helper for the tagged release pipeline (DATA-14).

    uv run python docker/release.py version              # the version every manifest agrees on
    uv run python docker/release.py check-tag v0.2.0     # the tag matches every manifest
    uv run python docker/release.py tags 0.2.0 ghcr.io/owner/campus-tickets
    uv run python docker/release.py notes v0.2.0         # Markdown notes since the previous tag

A release is a tag ``vMAJOR.MINOR.PATCH`` on a commit whose Python and npm
manifests all carry that version. The workflow (.github/workflows/release.yml)
refuses any other tag, builds the images, tags them ``VERSION`` and
``MAJOR.MINOR``, and writes the notes from the commits since the last tag,
grouped by task code.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tomllib
from collections import OrderedDict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TAG = re.compile(r"^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
COMMIT = re.compile(
    r"^(?P<type>[a-z]+)\((?P<scope>[a-z]+)\): \[(?P<task>[A-Z]+-\d+)\] (?P<text>.+)$"
)
IMAGES = ("api", "bitcoind")

# Every manifest that carries the project version.
PYPROJECTS = (
    "pyproject.toml",
    "packages/model/pyproject.toml",
    "services/api/pyproject.toml",
    "services/chain/pyproject.toml",
    "services/data/pyproject.toml",
)
PACKAGES = (
    "package.json",
    "packages/ui/package.json",
    "apps/organizer-panel/package.json",
    "apps/gate-scanner/package.json",
    "apps/wallet/package.json",
    "apps/reports/package.json",
)


class ReleaseError(Exception):
    pass


def manifest_versions(root: Path = ROOT) -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for path in PYPROJECTS:
        file = root / path
        versions[path] = (
            tomllib.loads(file.read_text())["project"].get("version") if file.exists() else None
        )
    for path in PACKAGES:
        file = root / path
        versions[path] = json.loads(file.read_text()).get("version") if file.exists() else None
    return versions


def project_version(root: Path = ROOT) -> str:
    """The one version all manifests carry; ReleaseError naming the odd ones otherwise."""
    versions = manifest_versions(root)
    missing = sorted(p for p, v in versions.items() if v is None)
    if missing:
        raise ReleaseError(f"no version in: {', '.join(missing)}")
    found = sorted(set(versions.values()))
    if len(found) != 1:
        detail = ", ".join(f"{p}={v}" for p, v in versions.items())
        raise ReleaseError(f"manifests disagree on the version: {detail}")
    return found[0]


def check_tag(tag: str, root: Path = ROOT) -> str:
    """The version of a release tag, if it is ``vX.Y.Z`` and every manifest says ``X.Y.Z``."""
    match = TAG.fullmatch(tag)
    if not match:
        raise ReleaseError(f"{tag!r} is not a release tag (vMAJOR.MINOR.PATCH)")
    version = tag[1:]
    current = project_version(root)
    if current != version:
        raise ReleaseError(f"tag {tag} but the manifests say {current}: bump them first")
    return version


def image_tags(version: str, registry: str) -> dict[str, list[str]]:
    """Each image's tags: the exact version and MAJOR.MINOR (never ``latest``)."""
    if not TAG.fullmatch(f"v{version}"):
        raise ReleaseError(f"{version!r} is not MAJOR.MINOR.PATCH")
    if not re.fullmatch(r"[a-z0-9][a-z0-9._/-]*[a-z0-9]", registry):
        raise ReleaseError(f"{registry!r} is not a lower-case registry path")
    minor = version.rsplit(".", 1)[0]
    return {name: [f"{registry}/{name}:{version}", f"{registry}/{name}:{minor}"] for name in IMAGES}


def release_notes(tag: str, subjects: list[str], previous: str | None) -> str:
    """Markdown notes: commits grouped by task code, in the order tasks first appear."""
    grouped: OrderedDict[str, list[str]] = OrderedDict()
    other: list[str] = []
    for subject in subjects:
        match = COMMIT.fullmatch(subject.strip())
        if match:
            grouped.setdefault(match["task"], []).append(
                f"{match['type']}({match['scope']}): {match['text']}"
            )
        elif subject.strip():
            other.append(subject.strip())
    since = f"since {previous}" if previous else "first release"
    lines = [f"## Campus Tickets {tag}", "", f"{len(subjects)} commits ({since})."]
    for task, items in grouped.items():
        lines += ["", f"### {task}", ""] + [f"- {item}" for item in items]
    if other:
        lines += ["", "### Other", ""] + [f"- {item}" for item in other]
    return "\n".join(lines) + "\n"


def _git(*args: str, root: Path = ROOT) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True
    ).stdout


def notes_for(tag: str, root: Path = ROOT) -> str:
    try:
        _git("rev-parse", "--verify", "--quiet", f"refs/tags/{tag}", root=root)
    except subprocess.CalledProcessError:
        raise ReleaseError(f"no tag {tag} in this repository") from None
    try:
        previous = _git("describe", "--tags", "--abbrev=0", f"{tag}^", root=root).strip()
    except subprocess.CalledProcessError:
        previous = None
    span = f"{previous}..{tag}" if previous else tag
    subjects = _git("log", "--reverse", "--format=%s", span, root=root).splitlines()
    return release_notes(tag, subjects, previous)


def main(argv: list[str]) -> int:
    try:
        match argv:
            case ["version"]:
                print(project_version())
            case ["check-tag", tag]:
                print(check_tag(tag))
            case ["tags", version, registry]:
                for name, tags in image_tags(version, registry).items():
                    print(name, *tags)
            case ["notes", tag]:
                sys.stdout.write(notes_for(tag))
            case _:
                print(__doc__, file=sys.stderr)
                return 2
    except ReleaseError as error:
        print(f"release: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
