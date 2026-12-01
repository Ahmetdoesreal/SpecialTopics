"""/gate/challenge and /gate/verify (contracts/openapi.yaml, tag gate)."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, Request

from campus_tickets_api.auth import (
    Principal,
    auth_responses,
    check_gate_device,
    require_roles,
)
from campus_tickets_api.events.repository import EventNotFoundError
from campus_tickets_api.gate.message import SLUG_PATTERN, is_valid_outpoint
from campus_tickets_api.gate.sync import MAX_SYNC_ENTRIES, GateSync
from campus_tickets_api.gate.verify import verify_response
from campus_tickets_api.problems import not_found, validation_failed

router = APIRouter(prefix="/gate", tags=["gate"])
JsonBody = Annotated[Any, Body()]
_SLUG_FIELDS = ("event_id", "gate_id")
PROBLEM = {"content": {"application/problem+json": {}}}
GateDevice = Annotated[Principal, Depends(require_roles("gate"))]
GATE_ONLY = {"x-roles": ["gate"]}


def _check_challenge_request(body: Any) -> dict[str, str]:
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key not in _SLUG_FIELDS
    ]
    for key in _SLUG_FIELDS:
        if key not in body:
            errors.append({"field": f"/{key}", "code": "required", "message": "Field is required"})
        elif not (isinstance(body[key], str) and SLUG_PATTERN.fullmatch(body[key])):
            errors.append(
                {"field": f"/{key}", "code": "invalid", "message": f"{key} must be a slug"}
            )
    if errors:
        raise validation_failed(errors)
    return body


@router.post(
    "/challenge",
    operation_id="createGateChallenge",
    summary="Issue a single-use gate challenge (format v1)",
    status_code=201,
    responses={404: PROBLEM, 422: PROBLEM, **auth_responses()},
    openapi_extra=GATE_ONLY,
)
def create_challenge(request: Request, device: GateDevice, body: JsonBody) -> dict[str, Any]:
    fields = _check_challenge_request(body)
    check_gate_device(device, fields["gate_id"])
    try:
        request.app.state.events.get(fields["event_id"])
    except EventNotFoundError:
        raise not_found(f"No event with id {fields['event_id']}") from None
    now = int(request.app.state.clock())
    return request.app.state.challenges.issue(fields["event_id"], fields["gate_id"], now)


@router.post(
    "/verify",
    operation_id="verifyGateResponse",
    summary="Verify a signed wallet response (format v1)",
    responses={422: PROBLEM, **auth_responses()},
    openapi_extra=GATE_ONLY,
)
def verify(request: Request, device: GateDevice, body: JsonBody) -> dict[str, Any]:
    # A GateVerifyResult always names the ticket; without a usable ticket_id
    # there is nothing to answer about, so that is a request error.
    if not isinstance(body, dict) or not is_valid_outpoint(body.get("ticket_id")):
        raise validation_failed(
            [{"field": "/ticket_id", "code": "invalid", "message": "ticket_id must be an outpoint"}]
        )
    # Only the gate that asked for the challenge may spend it.
    if isinstance(body.get("gate_id"), str):
        check_gate_device(device, body["gate_id"])
    state = request.app.state
    return verify_response(
        body,
        challenges=state.challenges,
        tickets=state.tickets,
        now=int(state.clock()),
        chain=state.chain,
        checkins=state.checkins,
        ledger=state.sync_ledger,
    )


def _check_sync_request(body: Any) -> dict[str, Any]:
    """The batch's shape; each entry's response is checked later, entry by entry."""
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key not in (*_SLUG_FIELDS, "entries")
    ]
    for key in _SLUG_FIELDS:
        if key not in body:
            errors.append({"field": f"/{key}", "code": "required", "message": "Field is required"})
        elif not (isinstance(body[key], str) and SLUG_PATTERN.fullmatch(body[key])):
            errors.append(
                {"field": f"/{key}", "code": "invalid", "message": f"{key} must be a slug"}
            )
    entries = body.get("entries")
    if "entries" not in body:
        errors.append({"field": "/entries", "code": "required", "message": "Field is required"})
    elif not isinstance(entries, list) or not entries:
        errors.append(
            {"field": "/entries", "code": "invalid", "message": "entries must be a non-empty list"}
        )
    elif len(entries) > MAX_SYNC_ENTRIES:
        errors.append(
            {
                "field": "/entries",
                "code": "too_many",
                "message": f"at most {MAX_SYNC_ENTRIES} entries per request",
            }
        )
    else:
        for index, entry in enumerate(entries):
            errors.extend(_entry_errors(index, entry))
    if errors:
        raise validation_failed(errors[:50])
    return body


def _entry_errors(index: int, entry: Any) -> list[dict[str, str]]:
    where = f"/entries/{index}"
    if not isinstance(entry, dict):
        return [{"field": where, "code": "invalid", "message": "entry must be an object"}]
    errors = [
        {"field": f"{where}/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in entry
        if key not in ("response", "checked_in_at")
    ]
    if not isinstance(entry.get("response"), dict):
        errors.append(
            {
                "field": f"{where}/response",
                "code": "invalid",
                "message": "response must be an object",
            }
        )
    at = entry.get("checked_in_at")
    if not (isinstance(at, int) and not isinstance(at, bool) and 0 <= at <= 9_999_999_999):
        errors.append(
            {
                "field": f"{where}/checked_in_at",
                "code": "invalid",
                "message": "checked_in_at must be Unix seconds",
            }
        )
    return errors


@router.post(
    "/sync",
    operation_id="syncGateCheckins",
    summary="Send check-ins a gate admitted offline (first entry wins)",
    responses={404: PROBLEM, 422: PROBLEM, **auth_responses()},
    openapi_extra=GATE_ONLY,
)
def sync(request: Request, device: GateDevice, body: JsonBody) -> dict[str, Any]:
    fields = _check_sync_request(body)
    check_gate_device(device, fields["gate_id"])
    state = request.app.state
    try:
        state.events.get(fields["event_id"])
    except EventNotFoundError:
        raise not_found(f"No event with id {fields['event_id']}") from None
    batch = GateSync(
        state, event_id=fields["event_id"], gate_id=fields["gate_id"], now=int(state.clock())
    )
    return batch.run(fields["entries"])
