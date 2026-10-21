"""FastAPI application factory."""

from __future__ import annotations

from fastapi import FastAPI

from campus_tickets_api import problems

API_VERSION = "0.1.0"


def create_app() -> FastAPI:
    """Build the API."""
    app = FastAPI(
        title="Campus Concert Tickets API",
        version=API_VERSION,
        description="Implements contracts/openapi.yaml. Errors are application/problem+json.",
    )
    problems.install(app)
    return app


app = create_app()
