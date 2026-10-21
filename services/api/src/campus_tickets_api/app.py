"""FastAPI application factory."""

from __future__ import annotations

from fastapi import FastAPI

from campus_tickets_api import problems
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.events.router import router as events_router

API_VERSION = "0.1.0"


def create_app(events: InMemoryEventRepository | None = None) -> FastAPI:
    """Build the API; pass a repository to share or seed state (tests)."""
    app = FastAPI(
        title="Campus Concert Tickets API",
        version=API_VERSION,
        description="Implements contracts/openapi.yaml. Errors are application/problem+json.",
    )
    app.state.events = events if events is not None else InMemoryEventRepository()
    problems.install(app)
    app.include_router(events_router)
    return app


app = create_app()
