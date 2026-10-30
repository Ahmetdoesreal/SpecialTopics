"""FastAPI application factory."""

from __future__ import annotations

import time
from collections.abc import Callable

from fastapi import FastAPI

from campus_tickets_api import problems
from campus_tickets_api.auth import TokenRegistry
from campus_tickets_api.chain import ChainClient, MockChain
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.events.router import router as events_router
from campus_tickets_api.gate.challenges import ChallengeStore
from campus_tickets_api.gate.router import router as gate_router
from campus_tickets_api.mint.service import MintService
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from campus_tickets_api.tickets.router import router as tickets_router
from campus_tickets_api.transfers.repository import InMemoryTransferRepository
from campus_tickets_api.transfers.router import router as transfers_router

API_VERSION = "0.1.0"


def create_app(
    events: InMemoryEventRepository | None = None,
    *,
    tickets: InMemoryTicketRepository | None = None,
    challenges: ChallengeStore | None = None,
    chain: ChainClient | None = None,
    transfers: InMemoryTransferRepository | None = None,
    clock: Callable[[], float] = time.time,
    tokens: TokenRegistry | None = None,
) -> FastAPI:
    """Build the API; pass repositories/chain/clock to share or seed state (tests).

    Without ``chain`` a ``MockChain`` is used (v1: no bitcoind needed). Without
    ``tokens`` the device tokens come from ``CAMPUS_TICKETS_API_TOKENS`` (API-13);
    with none configured, every organizer/gate operation answers 401.
    """
    app = FastAPI(
        title="Campus Concert Tickets API",
        version=API_VERSION,
        description="Implements contracts/openapi.yaml. Errors are application/problem+json.",
    )
    app.state.events = events if events is not None else InMemoryEventRepository()
    app.state.tickets = tickets if tickets is not None else InMemoryTicketRepository()
    app.state.transfers = transfers if transfers is not None else InMemoryTransferRepository()
    app.state.challenges = challenges if challenges is not None else ChallengeStore()
    app.state.chain = chain if chain is not None else MockChain()
    app.state.clock = clock
    app.state.tokens = tokens if tokens is not None else TokenRegistry.from_env()
    app.state.mint = MintService(app.state.events, app.state.tickets, app.state.chain)
    problems.install(app)
    app.include_router(events_router)
    app.include_router(tickets_router)
    app.include_router(transfers_router)
    app.include_router(gate_router)
    return app


app = create_app()
