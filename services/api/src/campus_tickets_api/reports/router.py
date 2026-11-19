"""/reports/* (contracts/openapi.yaml, tag reports), organizer only (API-14).

- ``GET /reports/summary``: every event with its minted / transferred / used
  counts (DATA-09) and the gate check-ins per hour of all events (DATA-10), the
  shape the reports screen (MODEL-08/09) reads;
- ``GET /reports/events/{event_id}``: one event's counts and hourly entries per
  gate, in the time zone ``?tz=`` names (IANA, default UTC);
- ``GET /reports/events/{event_id}/transfers``: each ticket's moves (DATA-10).

The numbers come from the store's RDF (mints, moves and check-ins written by
the API), not from the in-memory ticket repository.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import Annotated, Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from campus_tickets_data import TicketReport
from campus_tickets_model.iri import event_iri
from fastapi import APIRouter, Path, Query, Request

from campus_tickets_api.auth import auth_responses, protected
from campus_tickets_api.events.repository import EventNotFoundError
from campus_tickets_api.problems import not_found, validation_failed

router = APIRouter(prefix="/reports", tags=["reports"])

PROBLEM = {"content": {"application/problem+json": {}}}
EventId = Annotated[str, Path()]
TimeZone = Annotated[str, Query(max_length=64, description="IANA time zone, e.g. Europe/Istanbul")]


def _report(request: Request) -> TicketReport:
    return TicketReport(request.app.state.store)


def _now(request: Request) -> str:
    clock = getattr(request.app.state, "clock", time.time)
    return datetime.fromtimestamp(clock(), UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _event(request: Request, event_id: str) -> dict[str, Any]:
    try:
        return request.app.state.events.get(event_id)
    except EventNotFoundError:
        raise not_found(f"No event with id {event_id}") from None


def _zone(name: str):
    if name == "UTC":
        return UTC
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise validation_failed(
            [{"field": "/tz", "code": "invalid_timezone", "message": f"Unknown time zone {name!r}"}]
        ) from None


def _counts_row(event: dict[str, Any], counts) -> dict[str, Any]:
    return {
        "event_id": event["id"],
        "name": event["name"],
        "starts_at": event["starts_at"],
        "ends_at": event["ends_at"],
        "capacity": event["capacity"],
        "minted": counts.minted if counts else 0,
        "transferred": counts.transferred if counts else 0,
        "used": counts.used if counts else 0,
    }


@router.get(
    "/summary",
    operation_id="getReportSummary",
    summary="Ticket counts per event and check-ins per hour",
    responses=auth_responses(),
    **protected("organizer"),
)
def report_summary(request: Request) -> dict[str, Any]:
    report = _report(request)
    counts = {row.event: row for row in report.ticket_counts()}
    events = sorted(request.app.state.events.list(), key=lambda e: (e["starts_at"], e["id"]))
    rows, hours = [], []
    for event in events:
        iri = str(event_iri(event["id"]))
        rows.append(_counts_row(event, counts.get(iri)))
        for entry in report.hourly_entries(iri):
            hours.append({"event_id": event["id"], **entry.as_dict()})
    return {"generated_at": _now(request), "events": rows, "checkins_by_hour": hours}


@router.get(
    "/events/{event_id}",
    operation_id="getEventReport",
    summary="One event's ticket counts and hourly gate entries",
    responses={404: PROBLEM, 422: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def event_report(request: Request, event_id: EventId, tz: TimeZone = "UTC") -> dict[str, Any]:
    zone = _zone(tz)
    event = _event(request, event_id)
    report = _report(request)
    iri = str(event_iri(event["id"]))
    return {
        "generated_at": _now(request),
        **_counts_row(event, report.counts_for(iri)),
        "tz": tz,
        "checkins_by_hour": [entry.as_dict() for entry in report.hourly_entries(iri, tz=zone)],
    }


@router.get(
    "/events/{event_id}/transfers",
    operation_id="getEventTransferReport",
    summary="Each ticket of an event with its assignment and transfers",
    responses={404: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def event_transfers(request: Request, event_id: EventId) -> dict[str, Any]:
    event = _event(request, event_id)
    tickets = _report(request).transfer_history(str(event_iri(event["id"])))
    return {
        "generated_at": _now(request),
        "event_id": event["id"],
        "transferred": sum(1 for ticket in tickets if ticket.transfer_count > 0),
        "transfers": sum(ticket.transfer_count for ticket in tickets),
        "tickets": [ticket.as_dict() for ticket in tickets],
    }
