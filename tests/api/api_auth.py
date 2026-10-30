"""Device tokens the API tests use (API-13)."""

from __future__ import annotations

from campus_tickets_api.auth import TokenRegistry, hash_token

ORGANIZER_TOKEN = "test-organizer-token"
GATE_TOKENS = {"north-1": "test-gate-north-1", "south_2": "test-gate-south-2"}

CONFIG = ",".join(
    [f"organizer:panel-1:{hash_token(ORGANIZER_TOKEN)}"]
    + [f"gate:{gate}:{hash_token(token)}" for gate, token in GATE_TOKENS.items()]
)


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


ORGANIZER = bearer(ORGANIZER_TOKEN)


def gate_headers(gate_id: str = "north-1") -> dict[str, str]:
    return bearer(GATE_TOKENS[gate_id])


def registry() -> TokenRegistry:
    return TokenRegistry.parse(CONFIG)
