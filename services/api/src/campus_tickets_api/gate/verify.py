"""Gate verification order (contracts/gate-message-v1.md section 6)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.message import (
    MAX_CHALLENGE_LIFETIME_S,
    VERSION,
    is_well_formed_response,
    verify_signature,
)
from campus_tickets_api.tickets.repository import InMemoryTicketRepository


def _rejected(ticket_id: str, reason: str, **extra: Any) -> dict[str, Any]:
    return {"result": "rejected", "ticket_id": ticket_id, "reason": reason, **extra}


def verify_response(
    response: dict[str, Any],
    *,
    challenges: ChallengeStore,
    tickets: InMemoryTicketRepository,
    now: int,
) -> dict[str, Any]:
    """GateVerifyResult for a response whose ``ticket_id`` is a valid outpoint."""
    ticket_id = response["ticket_id"]
    # 1. version
    if response.get("v") != VERSION or isinstance(response.get("v"), bool):
        return _rejected(ticket_id, "unsupported_version")
    # 2. shape
    if not is_well_formed_response(response):
        return _rejected(ticket_id, "malformed")
    # 3. expiry and lifetime
    issued, expires = response["issued_at"], response["expires_at"]
    if not (issued <= now <= expires and expires - issued <= MAX_CHALLENGE_LIFETIME_S):
        return _rejected(ticket_id, "challenge_expired")
    # 4. nonce issued here and unused (burned from now on)
    nonce_problem = challenges.consume(response)
    if nonce_problem:
        return _rejected(ticket_id, nonce_problem)
    # 5. presented key is the ticket's current holder at its current output
    ticket = tickets.find(ticket_id)
    if (
        ticket is None
        or ticket["event_id"] != response["event_id"]
        or ticket["outpoint"] != response["outpoint"]
        or ticket["holder_pubkey"] != response["pubkey"]
    ):
        return _rejected(ticket_id, "not_holder")
    if ticket["status"] == "void":
        return _rejected(ticket_id, "ticket_void")
    # 6. signature
    if not verify_signature(response["pubkey"], response["sig"], response):
        return _rejected(ticket_id, "bad_signature")
    # 7. first use only
    first, first_at = tickets.check_in(ticket_id, datetime.fromtimestamp(now, UTC))
    if not first:
        return _rejected(ticket_id, "already_used", first_checkin_at=first_at)
    return {"result": "accepted", "ticket_id": ticket_id, "first_checkin_at": first_at}
