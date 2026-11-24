"""/events CRUD (contracts/openapi.yaml, operationIds listEvents ... deleteEvent)."""

from __future__ import annotations

import re
from datetime import UTC
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Body,
    Depends,
    Header,
    Path,
    Query,
    Request,
    Response,
)

from campus_tickets_api.auth import auth_responses, protected
from campus_tickets_api.events.models import Event
from campus_tickets_api.events.repository import (
    EventNotEditableError,
    EventNotFoundError,
    InMemoryEventRepository,
)
from campus_tickets_api.events.validation import parse_date_time, validate_event_input
from campus_tickets_api.mint.models import MintJob
from campus_tickets_api.mint.service import EventNotMintableError
from campus_tickets_api.paging import PAGE_HEADERS, describe, page_request, paginate
from campus_tickets_api.problems import conflict, not_found, validation_failed

router = APIRouter(prefix="/events", tags=["events"])

# No pattern: an id that is not a Slug cannot exist, so it is a 404 rather than a 422.
EventId = Annotated[str, Path()]
JsonBody = Annotated[Any, Body()]
EXAMPLE_INPUT = {
    "name": "Spring Fest 2027",
    "venue": "Main Campus Amphitheatre",
    "starts_at": "2027-05-14T18:00:00Z",
    "ends_at": "2027-05-14T23:00:00Z",
    "capacity": 300,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 25000,
}
EVENT_INPUT_BODY = {
    "requestBody": {
        "required": True,
        "content": {
            "application/json": {
                "schema": {"$ref": "#/components/schemas/EventInput"},
                "example": EXAMPLE_INPUT,
            }
        },
    }
}
PROBLEM = {"content": {"application/problem+json": {}}}
IDEMPOTENCY_KEY = re.compile(r"^[\x21-\x7e]{1,128}$")


def get_repository(request: Request) -> InMemoryEventRepository:
    return request.app.state.events


Repository = Annotated[InMemoryEventRepository, Depends(get_repository)]


def _checked(body: Any) -> dict[str, Any]:
    errors = validate_event_input(body)
    if errors:
        raise validation_failed(errors)
    return body


def _missing(event_id: str):
    return not_found(f"No event with id {event_id}")


@router.get(
    "",
    operation_id="listEvents",
    summary="List events",
    response_model=list[Event],
    response_model_exclude_unset=True,  # an event without a venue has no "venue" key
    responses={200: {"headers": PAGE_HEADERS}, 422: PROBLEM},
)
def list_events(
    repo: Repository,
    request: Request,
    response: Response,
    limit: Annotated[str | None, Query()] = None,
    cursor: Annotated[str | None, Query()] = None,
) -> list[dict[str, Any]]:
    wanted = page_request(limit, cursor)
    page = paginate(repo.list(), _event_order, wanted)
    describe(request, response, page, wanted.limit)
    return page.items


def _event_order(event: dict[str, Any]) -> tuple[str, str]:
    """Start time (UTC, fixed width so text order is time order), then id."""
    starts = parse_date_time(event["starts_at"])
    utc = starts.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ") if starts else ""
    return (utc, event["id"])


@router.post(
    "",
    operation_id="createEvent",
    summary="Create an event",
    status_code=201,
    response_model=Event,
    response_model_exclude_unset=True,
    responses={422: PROBLEM, **auth_responses()},
    **protected("organizer", openapi_extra=EVENT_INPUT_BODY),
)
def create_event(repo: Repository, request: Request, response: Response, body: JsonBody):
    event = repo.create(_checked(body))
    response.headers["Location"] = str(request.url_for("getEvent", event_id=event["id"]).path)
    return event


@router.get(
    "/{event_id}",
    name="getEvent",
    operation_id="getEvent",
    summary="Get an event",
    response_model=Event,
    response_model_exclude_unset=True,
    responses={404: PROBLEM},
)
def get_event(repo: Repository, event_id: EventId):
    try:
        return repo.get(event_id)
    except EventNotFoundError:
        raise _missing(event_id) from None


@router.put(
    "/{event_id}",
    operation_id="replaceEvent",
    summary="Replace an event (only while status is draft)",
    response_model=Event,
    response_model_exclude_unset=True,
    responses={404: PROBLEM, 409: PROBLEM, 422: PROBLEM, **auth_responses()},
    **protected("organizer", openapi_extra=EVENT_INPUT_BODY),
)
def replace_event(repo: Repository, event_id: EventId, body: JsonBody):
    try:
        repo.get(event_id)  # 404 before 422: a missing event is the bigger problem
        return repo.replace(event_id, _checked(body))
    except EventNotFoundError:
        raise _missing(event_id) from None
    except EventNotEditableError as exc:
        raise conflict("event_not_editable", str(exc)) from None


@router.delete(
    "/{event_id}",
    operation_id="deleteEvent",
    summary="Delete an event (only while status is draft)",
    status_code=204,
    response_class=Response,
    responses={404: PROBLEM, 409: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def delete_event(repo: Repository, event_id: EventId) -> Response:
    try:
        repo.delete(event_id)
    except EventNotFoundError:
        raise _missing(event_id) from None
    except EventNotEditableError as exc:
        raise conflict("event_not_editable", str(exc)) from None
    return Response(status_code=204)


@router.post(
    "/{event_id}/mint",
    operation_id="mintEventTickets",
    summary="Mint one ticket output per seat, locked to the club key (P2WPKH)",
    description=(
        "Idempotent: a repeated request with the same Idempotency-Key returns the same job, "
        "and a job whose transaction was broadcast but not yet confirmed is resumed, never "
        "minted again."
    ),
    status_code=202,
    response_model=MintJob,
    responses={404: PROBLEM, 409: PROBLEM, 422: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def mint_event_tickets(
    request: Request,
    event_id: EventId,
    background: BackgroundTasks,
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
):
    service = request.app.state.mint
    if idempotency_key is not None and not IDEMPOTENCY_KEY.fullmatch(idempotency_key):
        raise validation_failed(
            [
                {
                    "field": "Idempotency-Key",
                    "code": "invalid",
                    "message": "Idempotency-Key must be 1-128 visible ASCII characters",
                }
            ]
        )
    try:
        job = service.start(event_id, idempotency_key)
    except EventNotFoundError:
        raise _missing(event_id) from None
    except EventNotMintableError as exc:
        raise conflict("event_not_draft", str(exc)) from None
    if job["status"] in ("pending", "broadcast"):
        background.add_task(_run_quietly, service, event_id)
    return job


def _run_quietly(service, event_id: str) -> None:
    # A replayed request may find the job already running or finished.
    try:
        service.run(event_id)
    except ValueError:
        pass
