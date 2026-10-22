"""Minimal Bitcoin Core JSON-RPC client (stdlib only).

Amounts are parsed as Decimal so BTC values never pass through floats.
"""

from __future__ import annotations

import base64
import json
import urllib.error
import urllib.request
from decimal import Decimal
from pathlib import Path
from typing import Any


class RpcError(RuntimeError):
    """An error object returned by bitcoind."""

    def __init__(self, method: str, error: dict[str, Any]) -> None:
        super().__init__(f"{method}: {error.get('code')}: {error.get('message')}")
        self.method = method
        self.code = error.get("code")
        self.message = error.get("message")


def _json_default(value: Any) -> Any:
    if isinstance(value, Decimal):
        return float(value) if value == value.to_integral_value() else str(value)
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


class BitcoinRpc:
    """JSON-RPC to bitcoind, optionally scoped to one wallet (``/wallet/<name>``).

    Authenticate with ``user``/``password`` or a ``cookie_file`` (``.cookie``).
    """

    def __init__(
        self,
        url: str,
        *,
        user: str | None = None,
        password: str | None = None,
        cookie_file: str | Path | None = None,
        wallet: str | None = None,
        timeout: float = 30,
    ) -> None:
        if cookie_file is not None:
            user, _, password = Path(cookie_file).read_text().strip().partition(":")
        if not user or password is None:
            raise ValueError("RPC credentials required (user/password or cookie_file)")
        self.url = url.rstrip("/") + (f"/wallet/{wallet}" if wallet else "")
        self.wallet = wallet
        self.timeout = timeout
        self._auth = base64.b64encode(f"{user}:{password}".encode()).decode()
        self._base = url.rstrip("/")
        self._credentials = (user, password)

    def for_wallet(self, wallet: str) -> BitcoinRpc:
        user, password = self._credentials
        return BitcoinRpc(
            self._base, user=user, password=password, wallet=wallet, timeout=self.timeout
        )

    def call(self, method: str, *params: Any) -> Any:
        body = json.dumps(
            {"jsonrpc": "1.0", "id": method, "method": method, "params": list(params)},
            default=_json_default,
        ).encode()
        request = urllib.request.Request(
            self.url,
            data=body,
            headers={"Authorization": f"Basic {self._auth}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = json.loads(response.read(), parse_float=Decimal)
        except urllib.error.HTTPError as error:
            raw = error.read()
            try:
                payload = json.loads(raw, parse_float=Decimal)
            except ValueError:
                raise RpcError(method, {"code": error.code, "message": error.reason}) from error
        if payload.get("error"):
            raise RpcError(method, payload["error"])
        return payload["result"]
