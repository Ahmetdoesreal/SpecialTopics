"""Ticket transfers (API-08).

1. ``POST /tickets/{id}/transfers`` (public): the resale rules are checked and the
   club builds the transfer PSBT (CHAIN-07); the request carries it for the
   holder's wallet to sign.
2. ``POST /transfers/{id}/psbt`` (public): the holder's signed PSBT. The chain
   service checks it is exactly this move with a valid holder signature
   (CHAIN-08, without broadcasting). A transfer with an unusual history
   (``flags.py``) is kept as ``flagged`` (202); any other is co-signed by the
   club, broadcast and recorded at once (``completed``).
3. ``GET /transfers?status=flagged``, ``POST /transfers/{id}/approve`` and
   ``/reject`` (organizer): the organizer decides on flagged transfers. A
   rejected transfer's fee inputs are unlocked in the club wallet.
"""

from __future__ import annotations

import logging
import re
import threading
from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated, Any

from campus_tickets_data.provenance import ProvenanceError
from fastapi import APIRouter, Body, Path, Query, Request, Response

from campus_tickets_api.auth import auth_responses, protected
from campus_tickets_api.chain import PSBT_REFUSALS, ChainError, lock_height_for
from campus_tickets_api.events.validation import parse_date_time
from campus_tickets_api.paging import PAGE_HEADERS, describe, page_request, paginate
from campus_tickets_api.problems import ProblemError, conflict, not_found, validation_failed
from campus_tickets_api.rules import check_transfer, next_transfer_number
from campus_tickets_api.tickets.repository import TicketNotFoundError
from campus_tickets_api.transfers.flags import transfer_flags
from campus_tickets_api.transfers.repository import (
    TRANSFER_STATUSES,
    StatusChangedError,
    TransferPendingError,
)

log = logging.getLogger(__name__)
router = APIRouter(prefix="/tickets", tags=["tickets"])
transfers_router = APIRouter(prefix="/transfers", tags=["tickets"])
MAX_PSBT_CHARS = 100_000
PSBT_BODY = {
    "requestBody": {
        "required": True,
        "content": {"application/json": {"schema": {"$ref": "#/components/schemas/SignedPsbt"}}},
    }
}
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


def _public(transfer: dict[str, Any]) -> dict[str, Any]:
    """The request without the server-side fields (signed PSBT, spent outpoint)."""
    return {k: v for k, v in transfer.items() if not k.startswith("_")}


def _chain_failed(exc: ChainError) -> ProblemError:
    return ProblemError(502, "chain_error", "Chain operation failed", detail=str(exc))


def _lock_height(state, ticket: dict[str, Any], event: dict[str, Any]) -> int:
    if ticket.get("lock_height") is not None:
        return int(ticket["lock_height"])
    ends_at = parse_date_time(event["ends_at"]).timestamp()
    return lock_height_for(state.chain.tip_height(), state.clock(), ends_at)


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
        open_request = next(
            (r for r in state.transfers.for_ticket(ticket_id) if r["status"] in OPEN),
            None,
        )
        if open_request is not None:
            raise conflict(
                "transfer_pending",
                f"ticket {ticket_id} already has a pending transfer request {open_request['id']}",
            )
        lock_height = _lock_height(state, ticket, event)
        try:
            move = state.chain.build_transfer(
                ticket["outpoint"], ticket["holder_pubkey"], lock_height, to_pubkey
            )
        except ChainError as exc:
            raise _chain_failed(exc) from None
        try:
            created = state.transfers.create(
                ticket_id=ticket_id,
                from_pubkey=ticket["holder_pubkey"],
                to_pubkey=to_pubkey,
                price=price,
                currency=event["currency"],
                transfer_number=next_transfer_number(ticket),
                created_at=_now(request),
                psbt=move.psbt,
                txid=move.txid,
                _outpoint=ticket["outpoint"],
                _lock_height=lock_height,
            )
        except TransferPendingError as exc:
            _release(state, move.psbt)
            raise conflict("transfer_pending", str(exc)) from None
        return _public(created)


OPEN = ("pending", "flagged")


def _release(state, psbt: str) -> None:
    try:
        state.chain.release_transfer(psbt)
    except ChainError as exc:
        log.warning("fee inputs of a dropped transfer not unlocked: %s", exc)


def _transfer(request: Request, transfer_id: str) -> dict[str, Any]:
    found = request.app.state.transfers.get(transfer_id)
    if found is None:
        raise not_found(f"No transfer request with id {transfer_id}")
    return found


def _check_psbt_body(body: Any) -> str:
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key != "psbt"
    ]
    psbt = body.get("psbt")
    if "psbt" not in body:
        errors.append({"field": "/psbt", "code": "required", "message": "Field is required"})
    elif not (isinstance(psbt, str) and 0 < len(psbt) <= MAX_PSBT_CHARS):
        errors.append(
            {"field": "/psbt", "code": "invalid_psbt", "message": "psbt must be a base64 PSBT"}
        )
    if errors:
        raise validation_failed(errors)
    return psbt


def _current_ticket(state, transfer: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """The ticket and event, refusing if the ticket moved or the rules now fail."""
    ticket = state.tickets.get(transfer["ticket_id"])
    if (ticket.get("outpoint"), ticket.get("holder_pubkey")) != (
        transfer["_outpoint"],
        transfer["from_pubkey"],
    ):
        raise conflict(
            "ticket_changed", f"ticket {ticket['id']} moved since the transfer was requested"
        )
    event = state.events.get(ticket["event_id"])
    violations = check_transfer(
        ticket, event, to_pubkey=transfer["to_pubkey"], price=transfer["price"]
    )
    if violations:
        raise rule_violation([v.as_error() for v in violations])
    return ticket, event


def _complete(state, transfer: dict[str, Any], ticket: dict[str, Any], signed: str, *, at: str):
    """Co-sign and broadcast, then move the ticket and write its history."""
    try:
        outpoint = state.chain.complete_transfer(
            signed,
            transfer["_outpoint"],
            transfer["from_pubkey"],
            transfer["_lock_height"],
            transfer["to_pubkey"],
        )
    except ChainError as exc:
        if exc.code in PSBT_REFUSALS:
            raise _psbt_refused(exc) from None
        raise _chain_failed(exc) from None
    state.tickets.update(
        ticket["id"],
        outpoint=outpoint,
        holder_pubkey=transfer["to_pubkey"],
        lock_height=transfer["_lock_height"],
        transfer_count=ticket.get("transfer_count", 0) + 1,
    )
    txid, _, vout = outpoint.partition(":")
    try:
        state.provenance.record_move(
            "transfer",
            txid,
            mint_outpoint=ticket["id"],
            spent=transfer["_outpoint"],
            vout=int(vout),
            holder_pubkey=transfer["to_pubkey"],
            at=datetime.fromtimestamp(state.clock(), UTC),
            price=Decimal(transfer["price"]),
        )
    except ProvenanceError as exc:
        log.warning("history of %s not updated: %s", ticket["id"], exc)
    return state.transfers.update(
        transfer["id"], status="completed", txid=txid, completed_at=at, _signed_psbt=None
    )


def _psbt_refused(exc: ChainError) -> ProblemError:
    return ProblemError(
        422,
        "invalid_psbt",
        "The signed PSBT is not acceptable",
        detail=str(exc),
        errors=[{"field": "/psbt", "code": exc.code, "message": str(exc)}],
    )


@transfers_router.get(
    "/{transfer_id}",
    operation_id="getTransferRequest",
    summary="A transfer request: its PSBT to sign and its status",
    responses={404: PROBLEM},
)
def get_transfer(request: Request, transfer_id: Annotated[str, Path()]) -> dict[str, Any]:
    return _public(_transfer(request, transfer_id))


@transfers_router.post(
    "/{transfer_id}/psbt",
    operation_id="submitTransferPsbt",
    summary="Hand in the holder-signed transfer PSBT",
    description=(
        "The PSBT must be exactly the requested move, signed by the current holder. "
        "The club co-signs and broadcasts it (200, completed) unless the ticket's history "
        "is unusual: then it waits for an organizer (202, flagged, with flags)."
    ),
    openapi_extra=PSBT_BODY,
    responses={
        202: {"description": "Flagged for an organizer"},
        404: PROBLEM,
        409: PROBLEM,
        422: PROBLEM,
        502: PROBLEM,
    },
)
def submit_psbt(
    request: Request,
    response: Response,
    transfer_id: Annotated[str, Path()],
    body: Annotated[Any, Body()],
) -> dict[str, Any]:
    state = request.app.state
    _transfer(request, transfer_id)  # 404 before 422
    signed = _check_psbt_body(body)
    with _transfer_lock:
        transfer = _transfer(request, transfer_id)
        if transfer["status"] != "pending":
            raise conflict(
                "transfer_not_pending", f"transfer request {transfer_id} is {transfer['status']}"
            )
        ticket, _ = _current_ticket(state, transfer)
        try:
            state.chain.complete_transfer(
                signed,
                transfer["_outpoint"],
                transfer["from_pubkey"],
                transfer["_lock_height"],
                transfer["to_pubkey"],
                broadcast=False,
            )
        except ChainError as exc:
            if exc.code in PSBT_REFUSALS:
                raise _psbt_refused(exc) from None
            raise _chain_failed(exc) from None
        flags = transfer_flags(
            ticket,
            to_pubkey=transfer["to_pubkey"],
            history=state.provenance.history(ticket["id"]),
            event_tickets=state.tickets.list(event_id=ticket["event_id"]),
            now=datetime.fromtimestamp(state.clock(), UTC),
        )
        if flags:
            response.status_code = 202
            flagged = state.transfers.update(
                transfer_id,
                status="flagged",
                flags=[f.as_dict() for f in flags],
                flagged_at=_now(request),
                _signed_psbt=signed,
            )
            return _public(flagged)
        return _public(_complete(state, transfer, ticket, signed, at=_now(request)))


@transfers_router.get(
    "",
    operation_id="listTransferRequests",
    summary="Transfer requests, e.g. the flagged ones waiting for a decision",
    responses={200: {"headers": PAGE_HEADERS}, **auth_responses()},
    **protected("organizer"),
)
def list_transfers(
    request: Request,
    response: Response,
    status: Annotated[str | None, Query()] = None,
    limit: Annotated[str | None, Query()] = None,
    cursor: Annotated[str | None, Query()] = None,
) -> dict[str, Any]:
    if status is not None and status not in TRANSFER_STATUSES:
        raise validation_failed(
            [
                {
                    "field": "status",
                    "code": "invalid_status",
                    "message": f"status must be one of {', '.join(TRANSFER_STATUSES)}",
                }
            ]
        )
    wanted = page_request(limit, cursor)
    found = request.app.state.transfers.list(status=status)
    page = paginate(found, lambda t: (t["created_at"], t["id"]), wanted)
    describe(request, response, page, wanted.limit)
    return {"items": [_public(t) for t in page.items]}


def _flagged(request: Request, transfer_id: str) -> dict[str, Any]:
    transfer = _transfer(request, transfer_id)
    if transfer["status"] != "flagged":
        raise conflict(
            "transfer_not_flagged", f"transfer request {transfer_id} is {transfer['status']}"
        )
    return transfer


@transfers_router.post(
    "/{transfer_id}/approve",
    operation_id="approveTransfer",
    summary="Approve a flagged transfer: co-sign and broadcast it",
    responses={404: PROBLEM, 409: PROBLEM, 422: PROBLEM, 502: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def approve_transfer(request: Request, transfer_id: Annotated[str, Path()]) -> dict[str, Any]:
    state = request.app.state
    with _transfer_lock:
        transfer = _flagged(request, transfer_id)
        ticket, _ = _current_ticket(state, transfer)
        done = _complete(state, transfer, ticket, transfer["_signed_psbt"], at=_now(request))
        return _public(state.transfers.update(transfer_id, decided_at=done["completed_at"]))


@transfers_router.post(
    "/{transfer_id}/reject",
    operation_id="rejectTransfer",
    summary="Reject a flagged transfer; the ticket stays with its holder",
    responses={404: PROBLEM, 409: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def reject_transfer(request: Request, transfer_id: Annotated[str, Path()]) -> dict[str, Any]:
    state = request.app.state
    with _transfer_lock:
        transfer = _flagged(request, transfer_id)
        try:
            rejected = state.transfers.update(
                transfer_id,
                expect="flagged",
                status="rejected",
                decided_at=_now(request),
                _signed_psbt=None,
            )
        except StatusChangedError as exc:
            raise conflict("transfer_not_flagged", str(exc)) from None
    _release(state, transfer["_signed_psbt"] or transfer["psbt"])
    return _public(rejected)
