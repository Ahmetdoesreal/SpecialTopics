"""DATA-14: docker/setup.sh, the one-command stack setup, against a fake ``docker``
on PATH that records what it is asked to do (no containers are started)."""

from __future__ import annotations

import os
import shutil
import socket
import stat
import subprocess
import tomllib
from pathlib import Path

import pytest
from campus_tickets_api.auth import TokenRegistry

ROOT = Path(__file__).resolve().parents[2]
SETUP = ROOT / "docker" / "setup.sh"
COMPOSE = ROOT / "docker" / "docker-compose.yml"

FAKE_DOCKER = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  "compose version") echo "Docker Compose version v2.40.0" ;;
  *" ps -q") printf '%s' "${FAKE_RUNNING:-}" ;;
esac
exit 0
"""


class Setup:
    def __init__(self, tmp: Path) -> None:
        self.dir = tmp
        self.env_file = tmp / "stack.env"
        self.secrets = tmp / "secrets"
        self.log = tmp / "docker.log"
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        docker = bin_dir / "docker"
        docker.write_text(FAKE_DOCKER)
        docker.chmod(0o755)
        self.bin = bin_dir

    def run(self, *args: str, path: str | None = None, **env: str) -> subprocess.CompletedProcess:
        environ = {
            **os.environ,
            "PATH": path if path is not None else f"{self.bin}:{os.environ['PATH']}",
            "DOCKER_LOG": str(self.log),
            "CAMPUS_TICKETS_ENV_FILE": str(self.env_file),
            "CAMPUS_TICKETS_SECRETS_DIR": str(self.secrets),
            **env,
        }
        return subprocess.run(
            ["bash", str(SETUP), *args], env=environ, capture_output=True, text=True, timeout=60
        )

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines() if self.log.exists() else []

    def compose_calls(self) -> list[str]:
        prefix = f"compose -f {COMPOSE} --env-file {self.env_file} "
        return [c.removeprefix(prefix) for c in self.calls() if c.startswith(prefix)]

    def env(self) -> dict[str, str]:
        pairs = (
            line.split("=", 1)
            for line in self.env_file.read_text().splitlines()
            if line and not line.startswith("#")
        )
        return dict(pairs)

    def tokens(self) -> dict[str, tuple[str, str]]:
        found = {}
        for line in (self.secrets / "tokens").read_text().splitlines():
            if line.startswith("#"):
                continue
            role, device, token = line.split()
            found[role] = (device, token)
        return found


@pytest.fixture
def setup(tmp_path: Path) -> Setup:
    return Setup(tmp_path)


def free_ports(n: int) -> list[int]:
    sockets = [socket.socket() for _ in range(n)]
    for s in sockets:
        s.bind(("127.0.0.1", 0))
    ports = [s.getsockname()[1] for s in sockets]
    for s in sockets:
        s.close()
    return ports


def use_free_ports(setup: Setup) -> None:
    """A first run, then free ports in its env file, so the tests never meet a busy 8000."""
    api, oxigraph, bitcoind = free_ports(3)
    text = setup.env_file.read_text()
    for key, port in (
        ("CAMPUS_TICKETS_API_PORT", api),
        ("CAMPUS_TICKETS_OXIGRAPH_PORT", oxigraph),
        ("CAMPUS_TICKETS_BITCOIND_PORT", bitcoind),
    ):
        text = text.replace(f"{key}={setup.env()[key]}", f"{key}={port}")
    setup.env_file.write_text(text)


def test_first_run_writes_secrets_and_builds_the_stack(setup):
    done = setup.run("--no-wait", FAKE_RUNNING="already-up")
    assert done.returncode == 0, done.stderr
    env, tokens = setup.env(), setup.tokens()
    # Private files, only the token hashes in the env file.
    assert stat.S_IMODE(setup.env_file.stat().st_mode) == 0o600
    assert stat.S_IMODE((setup.secrets / "tokens").stat().st_mode) == 0o600
    assert stat.S_IMODE(setup.secrets.stat().st_mode) == 0o700
    registry = TokenRegistry.parse(env["CAMPUS_TICKETS_API_TOKENS"])
    organizer = registry.authenticate(tokens["organizer"][1])
    gate = registry.authenticate(tokens["gate"][1])
    assert (organizer.role, organizer.device_id) == ("organizer", "setup-organizer")
    assert (gate.role, gate.device_id) == ("gate", "north-1")
    for _, token in tokens.values():
        assert token not in setup.env_file.read_text()
        assert token in done.stdout  # shown once, to copy into the panel and the gate
    assert len(env["BITCOIN_RPC_PASSWORD"]) == 48
    assert env["CAMPUS_TICKETS_IMAGES"] == "campus-tickets"
    # Without --release the version is the project's own, from the root pyproject.toml.
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
    assert env["CAMPUS_TICKETS_VERSION"] == project
    # It looks whether the stack already runs (then its own ports are busy), then builds.
    assert setup.compose_calls() == ["ps -q", "up -d --build"]
    assert "Campus Tickets is up." in done.stdout
    assert "http://127.0.0.1:8000" in done.stdout


def test_a_second_run_keeps_the_secrets(setup):
    assert setup.run("--no-wait", FAKE_RUNNING="up").returncode == 0
    before_tokens = (setup.secrets / "tokens").read_text()
    before = setup.env()
    again = setup.run("--no-wait", FAKE_RUNNING="up")
    assert again.returncode == 0, again.stderr
    assert "Keeping" in again.stdout
    assert "New device tokens" not in again.stdout
    assert (setup.secrets / "tokens").read_text() == before_tokens
    assert setup.env() == before
    # Settings are replaced, never appended twice.
    assert setup.env_file.read_text().count("CAMPUS_TICKETS_VERSION=") == 1


def test_two_installs_get_different_secrets(tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    first, second = Setup(tmp_path / "a"), Setup(tmp_path / "b")
    for one in (first, second):
        assert one.run("--no-wait", FAKE_RUNNING="up").returncode == 0
    assert first.tokens() != second.tokens()
    assert first.env()["BITCOIN_RPC_PASSWORD"] != second.env()["BITCOIN_RPC_PASSWORD"]


@pytest.mark.parametrize(
    ("tag", "registry"),
    [
        ("v1.0.0", "ghcr.io/ahmetdoesreal/campus-tickets"),
        ("v1.0.1", "ghcr.io/ahmetdoesreal/specialtopics"),
    ],
)
def test_release_pulls_from_the_correct_default_registry(setup, tag, registry):
    result = setup.run("--release", tag, "--no-wait", FAKE_RUNNING="up")
    assert result.returncode == 0, result.stderr
    assert setup.env()["CAMPUS_TICKETS_IMAGES"] == registry
    assert "pull api bitcoind oxigraph" in setup.compose_calls()


def test_a_release_pulls_its_images_instead_of_building(setup):
    done = setup.run(
        "--release",
        "v0.2.0",
        "--registry",
        "ghcr.io/club/campus-tickets",
        "--no-wait",
        FAKE_RUNNING="up",
    )
    assert done.returncode == 0, done.stderr
    env = setup.env()
    assert (env["CAMPUS_TICKETS_IMAGES"], env["CAMPUS_TICKETS_VERSION"]) == (
        "ghcr.io/club/campus-tickets",
        "0.2.0",
    )
    assert setup.compose_calls() == ["ps -q", "pull api bitcoind oxigraph", "up -d --no-build"]
    # The compose file turns those settings into the released image names.
    config = (
        subprocess.run(
            [
                "docker",
                "compose",
                "-f",
                str(COMPOSE),
                "--env-file",
                str(setup.env_file),
                "config",
                "--images",
            ],
            capture_output=True,
            text=True,
        )
        if shutil.which("docker")
        else None
    )
    if config is not None and config.returncode == 0:
        assert "ghcr.io/club/campus-tickets/api:0.2.0" in config.stdout
        assert "ghcr.io/club/campus-tickets/bitcoind:0.2.0" in config.stdout


def test_waits_for_health_by_default_and_names_a_busy_port(setup):
    assert setup.run("--dry-run").returncode in (0, 1)  # writes the env file
    use_free_ports(setup)
    done = setup.run()
    assert done.returncode == 0, done.stderr
    assert setup.compose_calls()[-2:] == ["ps -q", "up -d --wait --build"]

    busy = socket.socket()
    busy.bind(("127.0.0.1", int(setup.env()["CAMPUS_TICKETS_OXIGRAPH_PORT"])))
    busy.listen()
    try:
        refused = setup.run("--no-wait")
    finally:
        busy.close()
    assert refused.returncode == 1
    assert "port" in refused.stderr and "CAMPUS_TICKETS_OXIGRAPH_PORT" in refused.stderr
    assert not setup.compose_calls()[-1].startswith("up")


def test_dry_run_prints_the_commands_and_starts_nothing(setup):
    done = setup.run("--dry-run", "--gate", "south_2")
    assert done.returncode in (0, 1), done.stderr  # 1 only if a default port is busy here
    assert setup.tokens()["gate"][0] == "south_2"
    if done.returncode == 0:
        assert (
            f"+ docker compose -f {COMPOSE} --env-file {setup.env_file} up -d --wait --build"
            in done.stdout
        )
        assert "Dry run: nothing was started." in done.stdout
    assert setup.compose_calls() == []


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--release", "0.2.0"], "release must be a tag like v0.2.0"),
        (["--release", "v1.2"], "release must be a tag like v0.2.0"),
        (["--release"], "--release needs a tag"),
        (["--gate", "north gate"], "gate id must be"),
        (["--registry", "GHCR.io/Club"], "registry must be a lower-case path"),
        (["--frobnicate"], "unknown option --frobnicate"),
    ],
)
def test_refuses_bad_options_before_writing_anything(setup, args, message):
    done = setup.run(*args)
    assert done.returncode == 1
    assert message in done.stderr
    assert not setup.env_file.exists()
    assert setup.calls() == []


def test_down_status_and_reset(setup):
    assert "nothing was set up" in setup.run("--down").stderr
    assert setup.run("--no-wait", FAKE_RUNNING="up").returncode == 0
    assert setup.run("--down").returncode == 0
    status = setup.run("--status")
    assert status.returncode == 0
    assert "Tokens:" in status.stdout
    refused = setup.run("--reset")
    assert refused.returncode == 1
    assert "add --yes" in refused.stderr
    assert setup.run("--reset", "--yes").returncode == 0
    assert setup.compose_calls()[-4:] == ["up -d --build", "down", "ps", "down -v"]
    assert setup.env_file.exists()  # the secrets outlive a reset


def test_says_what_to_install_when_docker_is_missing(setup, tmp_path):
    tools = tmp_path / "tools"
    tools.mkdir()
    for name in ("bash", "dirname", "sed", "od", "tr", "sha256sum", "cut"):
        found = shutil.which(name)
        if found:
            (tools / name).symlink_to(found)
    done = setup.run(path=str(tools))
    assert done.returncode == 1
    assert "docker is not installed" in done.stderr


def test_help_lists_the_commands(setup):
    done = setup.run("--help")
    assert done.returncode == 0
    for word in ("--release", "--status", "--down", "--reset --yes"):
        assert word in done.stdout
