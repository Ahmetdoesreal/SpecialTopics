"""GET /events/{event_id}/gate-tickets: the list a gate downloads before the doors
open, to check answers offline (GATE-07, GATE-08; contracts/schemas/gate-ticket-list).

Only tickets that can still get in are listed: assigned to a holder, not used,
not void and not taken as a souvenir. A ticket used before the download is left
out on purpose: a gate that goes offline afterwards must not let it in again.
Each entry carries the output's witness script (club + holder + CLTV lock), so
the gate holds what the chain would check.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any

from campus_tickets_chain.ticket_script import TicketScript
from fastapi import APIRouter, Depends, Request

from campus_tickets_api.auth import Principal, auth_responses, require_roles
from campus_tickets_api.chain import ChainError
from campus_tickets_api.events.repository import EventNotFoundError
from campus_tickets_api.problems import not_found

router = APIRouter(tags=["gate"])
PROBLEM = {"content": {"application/problem+json": {}}}
GateDevice = Annotated[Principal, Depends(require_roles("gate"))]


def _iso(seconds: float) -> str:
    return datetime.fromtimestamp(int(seconds), UTC).isoformat().replace("+00:00", "Z")


def can_enter(ticket: dict[str, Any]) -> bool:
    return (
        ticket.get("status") == "assigned"
        and ticket.get("holder_pubkey") is not None
        and ticket.get("lock_height") is not None
        and not ticket.get("checked_in_at")
        and not ticket.get("released_txid")
    )


def ticket_list(state: Any, event_id: str) -> dict[str, Any]:
    try:
        state.events.get(event_id)
    except EventNotFoundError:
        raise not_found(f"No event with id {event_id}") from None
    club = state.chain.club_pubkey
    tickets = [
        {
            "ticket_id": t["id"],
            "outpoint": t["outpoint"],
            "holder_pubkey": t["holder_pubkey"],
            "witness_script_hex": TicketScript.from_hex(
                t["holder_pubkey"], club, int(t["lock_height"])
            ).witness_script.hex(),
        }
        for t in state.tickets.list(event_id=event_id)
        if can_enter(t)
    ]
    listed: dict[str, Any] = {
        "event_id": event_id,
        "generated_at": _iso(state.clock()),
        "tickets": tickets,
    }
    try:
        listed["block_height"] = state.chain.tip_height()
    except ChainError:
        pass  # optional in the contract: the list is still right without it
    return listed


@router.get(
    "/events/{event_id}/gate-tickets",
    operation_id="getGateTicketList",
    summary="Valid ticket list for offline gate verification",
    responses={404: PROBLEM, **auth_responses()},
    openapi_extra={"x-roles": ["gate"]},
)
def get_gate_ticket_list(request: Request, device: GateDevice, event_id: str) -> dict[str, Any]:
    return ticket_list(request.app.state, event_id)
