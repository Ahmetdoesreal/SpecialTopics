"""Bearer-token roles for organizer and gate devices (API-13).

Each device gets its own random token. The API stores only ``sha256(token)``,
with the device's role and id, in ``CAMPUS_TICKETS_API_TOKENS``: entries
``role:device_id:sha256hex`` separated by commas or newlines, e.g.

    organizer:panel-1:9f86d0...,gate:north-1:2c26b4...

Roles (``contracts/openapi.yaml``, ``x-roles`` on each operation):

- ``organizer``: create, change, delete and mint events; assign tickets;
- ``gate``: gate challenges and verification. A gate token is bound to its
  device id: it may only act as the gate named by that id.

Reading events and tickets and asking for a transfer need no token. Without a
token, or with an unknown one, a protected call is ``401``; with the wrong role
it is ``403``. When no tokens are configured every protected call is ``401``:
there is no open default.

New token: ``python -m campus_tickets_api.auth new gate north-1`` prints the
token (give it to the device once) and the entry line (put it in the config).
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import secrets
import sys
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Annotated, Any

from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from campus_tickets_api.problems import ProblemError

ROLES = ("organizer", "gate")
ENV_VAR = "CAMPUS_TICKETS_API_TOKENS"
SCHEME = "bearerAuth"
REALM = "campus-tickets"
_DEVICE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")

_bearer = HTTPBearer(scheme_name=SCHEME, auto_error=False)


@dataclass(frozen=True)
class Principal:
    role: str
    device_id: str


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class TokenRegistry:
    """Known token hashes and the device each one belongs to."""

    def __init__(self, entries: Iterable[tuple[str, str, str]] = ()) -> None:
        self._by_hash: dict[str, Principal] = {}
        for role, device_id, token_hash in entries:
            self.add(role, device_id, token_hash)

    def add(self, role: str, device_id: str, token_hash: str) -> None:
        if role not in ROLES:
            raise ValueError(f"unknown role {role!r}; expected one of {', '.join(ROLES)}")
        if not _DEVICE_ID.fullmatch(device_id):
            raise ValueError(f"device id {device_id!r} must be a slug")
        token_hash = token_hash.lower()
        if not _SHA256.fullmatch(token_hash):
            raise ValueError(f"token hash for {device_id} must be 64 hex characters")
        if token_hash in self._by_hash:
            raise ValueError(f"token hash for {device_id} is used twice")
        self._by_hash[token_hash] = Principal(role, device_id)

    def add_token(self, role: str, device_id: str, token: str) -> None:
        self.add(role, device_id, hash_token(token))

    @classmethod
    def parse(cls, config: str) -> TokenRegistry:
        registry = cls()
        for raw in re.split(r"[,\n]", config):
            entry = raw.strip()
            if not entry or entry.startswith("#"):
                continue
            parts = entry.split(":")
            if len(parts) != 3:
                raise ValueError(f"token entry {entry[:40]!r} is not role:device_id:sha256")
            registry.add(*(part.strip() for part in parts))
        return registry

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> TokenRegistry:
        return cls.parse((os.environ if environ is None else environ).get(ENV_VAR, ""))

    def authenticate(self, token: str) -> Principal | None:
        # The lookup is by hash, so its timing says nothing about the token itself.
        return self._by_hash.get(hash_token(token))

    def principals(self) -> list[Principal]:
        return sorted(self._by_hash.values(), key=lambda p: (p.role, p.device_id))

    def __len__(self) -> int:
        return len(self._by_hash)


def unauthorized(detail: str, *, invalid: bool) -> ProblemError:
    challenge = f'Bearer realm="{REALM}"'
    if invalid:
        challenge += ', error="invalid_token"'
    return ProblemError(
        401, "unauthorized", "Unauthorized", detail=detail, headers={"WWW-Authenticate": challenge}
    )


def forbidden(code: str, detail: str) -> ProblemError:
    return ProblemError(403, code, "Forbidden", detail=detail, problem_type="/problems/forbidden")


def require_roles(*roles: str) -> Callable[..., Principal]:
    unknown = set(roles) - set(ROLES)
    if not roles or unknown:
        raise ValueError(f"bad roles {roles!r}")

    def dependency(
        request: Request,
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
    ) -> Principal:
        if credentials is None:
            raise unauthorized("This operation needs a bearer token", invalid=False)
        principal = request.app.state.tokens.authenticate(credentials.credentials)
        if principal is None:
            raise unauthorized("Unknown or revoked token", invalid=True)
        if principal.role not in roles:
            needed = " or ".join(roles)
            raise forbidden("role_not_allowed", f"This operation needs the {needed} role")
        return principal

    dependency.roles = roles  # type: ignore[attr-defined]
    return dependency


_PROBLEM = {"content": {"application/problem+json": {}}}


def protected(*roles: str, openapi_extra: dict[str, Any] | None = None) -> dict[str, Any]:
    """Route keyword arguments for an operation only ``roles`` may call.

    Use as ``@router.post(..., **protected("organizer"))``; the dependency's
    ``Principal`` is also available to the handler via ``Depends(require_roles(...))``.
    """
    return {
        "dependencies": [Depends(require_roles(*roles))],
        "openapi_extra": {**(openapi_extra or {}), "x-roles": list(roles)},
    }


def auth_responses() -> dict[int, dict[str, Any]]:
    return {401: _PROBLEM, 403: _PROBLEM}


def check_gate_device(principal: Principal, gate_id: Any) -> None:
    """A gate token only speaks for its own gate."""
    if principal.role == "gate" and gate_id != principal.device_id:
        raise forbidden(
            "gate_mismatch", f"This token belongs to gate {principal.device_id}, not {gate_id}"
        )


def main(argv: list[str] | None = None, *, out=None) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(
        prog="python -m campus_tickets_api.auth", description="Device tokens for the API."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    new = commands.add_parser("new", help="make a token and its config entry")
    new.add_argument("role", choices=ROLES)
    new.add_argument("device_id")
    check = commands.add_parser("check", help=f"validate {ENV_VAR} and list its devices")
    check.add_argument("--config", help=f"entries to check instead of ${ENV_VAR}")
    args = parser.parse_args(argv)
    try:
        if args.command == "new":
            token = secrets.token_urlsafe(32)
            TokenRegistry().add_token(args.role, args.device_id, token)  # validates the id
            out.write(f"token: {token}\nentry: {args.role}:{args.device_id}:{hash_token(token)}\n")
        else:
            config = args.config if args.config is not None else os.environ.get(ENV_VAR, "")
            registry = TokenRegistry.parse(config)
            for principal in registry.principals():
                out.write(f"{principal.role}\t{principal.device_id}\n")
            out.write(f"{len(registry)} token(s)\n")
    except ValueError as exc:
        parser.error(str(exc))
    return 0


if __name__ == "__main__":
    sys.exit(main())
