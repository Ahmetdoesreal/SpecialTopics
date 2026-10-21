"""Throwaway bitcoind regtest node for tests (stdlib only)."""

from __future__ import annotations

import base64
import json
import os
import secrets
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path


def find_bitcoind() -> str | None:
    """BITCOIND env var, then PATH, then the pinned local install."""
    candidates = [
        os.environ.get("BITCOIND"),
        shutil.which("bitcoind"),
        str(Path.home() / ".local/opt/bitcoin-29.0/bin/bitcoind"),
    ]
    return next((c for c in candidates if c and Path(c).is_file()), None)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class RpcError(RuntimeError):
    def __init__(self, error: dict):
        super().__init__(f"{error.get('code')}: {error.get('message')}")
        self.code = error.get("code")


class RegtestNode:
    def __init__(self, binary: str, datadir: Path):
        self.datadir = datadir
        self.rpc_port = _free_port()
        self.user = "test"
        self.password = secrets.token_hex(16)
        self._auth = base64.b64encode(f"{self.user}:{self.password}".encode()).decode()
        self.process = subprocess.Popen(
            [
                binary,
                "-regtest",
                f"-datadir={datadir}",
                f"-rpcport={self.rpc_port}",
                f"-port={_free_port()}",
                "-rpcbind=127.0.0.1",
                "-rpcallowip=127.0.0.1",
                f"-rpcuser={self.user}",
                f"-rpcpassword={self.password}",
                "-server",
                "-listen=0",
                "-dnsseed=0",
                "-txindex=1",
                "-fallbackfee=0.0002",
                "-printtoconsole=0",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

    def call(self, method: str, *params, wallet: str | None = None):
        url = f"http://127.0.0.1:{self.rpc_port}/" + (f"wallet/{wallet}" if wallet else "")
        body = json.dumps({"jsonrpc": "1.0", "id": method, "method": method, "params": params})
        request = urllib.request.Request(
            url,
            data=body.encode(),
            headers={"Authorization": f"Basic {self._auth}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.load(response)
        except urllib.error.HTTPError as error:
            payload = json.load(error)
        if payload.get("error"):
            raise RpcError(payload["error"])
        return payload["result"]

    def wait_ready(self, timeout: float = 30) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"bitcoind exited: {self.process.stderr.read().decode()}")
            try:
                self.call("getblockchaininfo")
                return
            except (OSError, RpcError):
                time.sleep(0.2)
        raise TimeoutError("bitcoind did not become ready")

    def stop(self) -> None:
        try:
            self.call("stop")
            self.process.wait(timeout=30)
        except Exception:
            self.process.kill()
            self.process.wait(timeout=10)
