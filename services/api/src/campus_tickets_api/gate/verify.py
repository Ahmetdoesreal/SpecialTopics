"""Gate verification order (contracts/gate-message-v1.md section 6).

API-11 makes the three state checks hold across workers and against the chain:

- the nonce is consumed in the shared store (``StoredChallenges``, DATA-08);
- step 5 also asks the chain whether the ticket's current output is still
  unspent (a ticket that moved on chain but not yet in the store is not the
  presenter's any more). If the node cannot answer quickly the store's view,
  kept current by the UTXO sync (DATA-05), decides: the gate is not stalled;
- the check-in is written to the store (``CheckInLog``, DATA-07): one entry per
  ticket whichever worker or gate wins, and the loser gets the first entry's time.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

from campus_tickets_data import CheckInError

from campus_tickets_api.chain import ChainError
from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.message import (
    MAX_CHALLENGE_LIFETIME_S,
    VERSION,
    is_well_formed_response,
    verify_signature,
)
from campus_tickets_api.tickets.repository import InMemoryTicketRepository

log = logging.getLogger(__name__)


def _rejected(ticket_id: str, reason: str, **extra: Any) -> dict[str, Any]:
    return {"result": "rejected", "ticket_id": ticket_id, "reason": reason, **extra}


def verify_response(
    response: dict[str, Any],
    *,
    challenges: ChallengeStore,
    tickets: InMemoryTicketRepository,
    now: int,
    chain: Any = None,
    checkins: Any = None,
    ledger: Any = None,
) -> dict[str, Any]:
    """GateVerifyResult for a response whose ``ticket_id`` is a valid outpoint.

    ``ledger`` (API-12): an accepted entry is noted there, so the same response sent
    again by /gate/sync (a gate that fell back to offline mid-request) is
    ``already_synced``, not a second entry.
    """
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
    nonce_problem = challenges.consume(response, now=now)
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
    if chain is not None and not _unspent_on_chain(chain, ticket["outpoint"]):
        return _rejected(ticket_id, "not_holder")
    # 6. signature
    if not verify_signature(response["pubkey"], response["sig"], response):
        return _rejected(ticket_id, "bad_signature")
    # 7. first use only
    at = datetime.fromtimestamp(now, UTC)
    if ledger is not None:
        ledger.claim(response["gate_id"], response["nonce"], ticket_id, now)
    stored = _record_in_store(checkins, ticket_id, response["gate_id"], at)
    if stored is not None:
        accepted, first_at = stored
        tickets.check_in(ticket_id, _parse(first_at))  # keep the API's view in step
        if not accepted:
            return _rejected(ticket_id, "already_used", first_checkin_at=first_at)
        return {"result": "accepted", "ticket_id": ticket_id, "first_checkin_at": first_at}
    first, first_at = tickets.check_in(ticket_id, at)
    if not first:
        return _rejected(ticket_id, "already_used", first_checkin_at=first_at)
    return {"result": "accepted", "ticket_id": ticket_id, "first_checkin_at": first_at}


def _unspent_on_chain(chain: Any, outpoint: str) -> bool:
    try:
        return chain.is_unspent(outpoint)
    except ChainError as exc:
        log.warning("chain lookup of %s failed, using the store's view: %s", outpoint, exc)
        return True


def _iso(at: datetime) -> str:
    return at.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _parse(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def _record_in_store(checkins: Any, ticket_id: str, gate_id: str, at: datetime):
    """(accepted, first check-in time) from the store, or None if the store has no
    history for this ticket (e.g. seeded straight into the API's repository)."""
    if checkins is None:
        return None
    try:
        result = checkins.record(ticket_id, gate_id=gate_id, at=at)
    except CheckInError:
        return None
    return result.accepted, _iso(result.check_in.at)
