"""POST /tickets/{ticket_id}/transfers (operationId requestTicketTransfer)."""

from __future__ import annotations

import re
import threading
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Body, Path, Request

from campus_tickets_api.problems import ProblemError, conflict, not_found, validation_failed
from campus_tickets_api.rules import check_transfer, next_transfer_number
from campus_tickets_api.tickets.repository import TicketNotFoundError
from campus_tickets_api.transfers.repository import TransferPendingError

router = APIRouter(prefix="/tickets", tags=["tickets"])
PROBLEM = {"content": {"application/problem+json": {}}}
PUBKEY = re.compile(r"^0[23][0-9a-f]{64}$")
TRANSFER_BODY = {
    "requestBody": {
        "required": True,
        "content": {"application/json": {"schema": {"$ref": "#/components/schemas/TransferInput"}}},
    }
}
# Rules read the ticket, then a request is stored: one at a time per process.
_transfer_lock = threading.Lock()


def _check_body(body: Any) -> tuple[str, int]:
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key not in ("to_pubkey", "price")
    ]
    for key in ("to_pubkey", "price"):
        if key not in body:
            errors.append({"field": f"/{key}", "code": "required", "message": "Field is required"})
    to_pubkey = body.get("to_pubkey")
    if "to_pubkey" in body and not (isinstance(to_pubkey, str) and PUBKEY.fullmatch(to_pubkey)):
        errors.append(
            {
                "field": "/to_pubkey",
                "code": "invalid_pubkey",
                "message": "to_pubkey must be a compressed secp256k1 key (66 lower-case hex)",
            }
        )
    price = body.get("price")
    valid_price = isinstance(price, int) and not isinstance(price, bool) and price >= 0
    if "price" in body and not valid_price:
        errors.append(
            {
                "field": "/price",
                "code": "invalid_money",
                "message": "price must be a non-negative integer in minor units",
            }
        )
    if errors:
        raise validation_failed(errors)
    return to_pubkey, price


def rule_violation(errors: list[dict[str, str]]) -> ProblemError:
    return ProblemError(
        422,
        "rule_violation",
        "Resale rule violated",
        errors=errors,
        problem_type="/problems/rule-violation",
    )


def _now(request: Request) -> str:
    stamp = datetime.fromtimestamp(int(request.app.state.clock()), UTC)
    return stamp.isoformat().replace("+00:00", "Z")


@router.post(
    "/{ticket_id}/transfers",
    operation_id="requestTicketTransfer",
    summary="Ask to resell or give a ticket to another key, subject to the resale rules",
    status_code=201,
    openapi_extra=TRANSFER_BODY,
    responses={404: PROBLEM, 409: PROBLEM, 422: PROBLEM},
)
def request_transfer(
    request: Request, ticket_id: Annotated[str, Path()], body: Annotated[Any, Body()]
) -> dict[str, Any]:
    state = request.app.state
    try:
        state.tickets.get(ticket_id)  # 404 before 422
    except TicketNotFoundError:
        raise not_found(f"No ticket with id {ticket_id}") from None
    to_pubkey, price = _check_body(body)
    with _transfer_lock:
        ticket = state.tickets.get(ticket_id)
        event = state.events.get(ticket["event_id"])
        violations = check_transfer(ticket, event, to_pubkey=to_pubkey, price=price)
        if violations:
            raise rule_violation([v.as_error() for v in violations])
        try:
            return state.transfers.create(
                ticket_id=ticket_id,
                from_pubkey=ticket["holder_pubkey"],
                to_pubkey=to_pubkey,
                price=price,
                currency=event["currency"],
                transfer_number=next_transfer_number(ticket),
                created_at=_now(request),
            )
        except TransferPendingError as exc:
            raise conflict("transfer_pending", str(exc)) from None
