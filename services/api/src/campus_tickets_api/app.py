"""FastAPI application factory."""

from __future__ import annotations

import time
from collections.abc import Callable

from fastapi import FastAPI

from campus_tickets_api import problems
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.events.router import router as events_router
from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.router import router as gate_router
from campus_tickets_api.tickets.repository import InMemoryTicketRepository

API_VERSION = "0.1.0"


def create_app(
    events: InMemoryEventRepository | None = None,
    *,
    tickets: InMemoryTicketRepository | None = None,
    challenges: ChallengeStore | None = None,
    clock: Callable[[], float] = time.time,
) -> FastAPI:
    """Build the API; pass repositories/clock to share or seed state (tests)."""
    app = FastAPI(
        title="Campus Concert Tickets API",
        version=API_VERSION,
        description="Implements contracts/openapi.yaml. Errors are application/problem+json.",
    )
    app.state.events = events if events is not None else InMemoryEventRepository()
    app.state.tickets = tickets if tickets is not None else InMemoryTicketRepository()
    app.state.challenges = challenges if challenges is not None else ChallengeStore()
    app.state.clock = clock
    problems.install(app)
    app.include_router(events_router)
    app.include_router(gate_router)
    return app


app = create_app()
