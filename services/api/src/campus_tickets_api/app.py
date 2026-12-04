"""FastAPI application factory."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from campus_tickets_data import CheckInLog, NonceStore, ProvenanceLog, TicketStore
from fastapi import FastAPI

from campus_tickets_api import problems
from campus_tickets_api.auth import TokenRegistry
from campus_tickets_api.chain import ChainClient, chain_from_env
from campus_tickets_api.chain.status_route import router as chain_status_router
from campus_tickets_api.events.oxigraph_repository import OxigraphEventRepository
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.events.router import router as events_router
from campus_tickets_api.gate.challenges import ChallengeStore, StoredChallenges, lifetime_from_env
from campus_tickets_api.gate.router import router as gate_router
from campus_tickets_api.gate.sync import SyncLedger
from campus_tickets_api.gate.ticket_list import router as gate_ticket_list_router
from campus_tickets_api.limits import RequestLimits
from campus_tickets_api.linked_data import router as linked_data_router
from campus_tickets_api.mint.service import MintService
from campus_tickets_api.recovery import HistoryBacklog, PendingAssignments
from campus_tickets_api.reports.router import router as reports_router
from campus_tickets_api.storage import StoreUnavailableError, store_from_env
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from campus_tickets_api.tickets.router import router as tickets_router
from campus_tickets_api.transfers.repository import InMemoryTransferRepository
from campus_tickets_api.transfers.router import router as transfers_router
from campus_tickets_api.transfers.router import transfers_router as transfer_requests_router

API_VERSION = "0.1.0"


# Seconds a client should wait before repeating a request the store could not serve.
RETRY_AFTER_S = 2


def create_app(
    events: InMemoryEventRepository | OxigraphEventRepository | None = None,
    *,
    tickets: InMemoryTicketRepository | None = None,
    challenges: ChallengeStore | None = None,
    chain: ChainClient | None = None,
    transfers: InMemoryTransferRepository | None = None,
    clock: Callable[[], float] = time.time,
    tokens: TokenRegistry | None = None,
    store: Any = None,
) -> FastAPI:
    """Build the API; pass repositories/chain/clock to share or seed state (tests).

    Without ``chain`` the chain comes from the environment (API-05): the club
    wallet on ``BITCOIND_RPC_URL`` if set, else a ``MockChain`` (no bitcoind needed). Without
    ``tokens`` the device tokens come from ``CAMPUS_TICKETS_API_TOKENS`` (API-13);
    with none configured, every organizer/gate operation answers 401. The gate
    challenge lifetime comes from ``CAMPUS_TICKETS_GATE_CHALLENGE_S`` (default 60 s).

    Without ``events`` the events live in Oxigraph (API-02): in ``store`` if
    given, else in the store ``OXIGRAPH_URL`` / ``OXIGRAPH_PATH`` names, else
    in an in-memory Oxigraph store.
    """
    app = FastAPI(
        title="Campus Concert Tickets API",
        version=API_VERSION,
        description="Implements contracts/openapi.yaml. Errors are application/problem+json.",
    )
    if events is None:
        events = OxigraphEventRepository(store if store is not None else store_from_env())
    if store is None:
        store = getattr(events, "store", None) or TicketStore()
    app.state.store = store
    # Ticket history as PROV-O (DATA-04): mints and moves, next to the event records.
    app.state.provenance = ProvenanceLog(store)
    app.state.events = events
    app.state.tickets = tickets if tickets is not None else InMemoryTicketRepository()
    app.state.transfers = transfers if transfers is not None else InMemoryTransferRepository()
    # Gate nonces and check-ins live in the shared store (API-11): single-use across
    # workers and restarts, one entry per ticket.
    app.state.challenges = (
        challenges
        if challenges is not None
        else StoredChallenges(NonceStore(store), lifetime_s=lifetime_from_env())
    )
    # API-06: half-finished assignments and history writes that wait for the store.
    app.state.pending_assignments = PendingAssignments()
    app.state.history_backlog = HistoryBacklog(app.state.provenance)
    app.state.checkins = CheckInLog(store, app.state.provenance)
    # API-12: (gate, nonce) pairs already turned into check-ins, online or by /gate/sync.
    app.state.sync_ledger = SyncLedger()
    app.state.chain = chain if chain is not None else chain_from_env()
    app.state.clock = clock
    app.state.tokens = tokens if tokens is not None else TokenRegistry.from_env()
    app.state.mint = MintService(
        app.state.events,
        app.state.tickets,
        app.state.chain,
        provenance=app.state.provenance,
        clock=clock,
    )
    problems.install(app)
    app.add_middleware(RequestLimits)  # API-03: size, media type and depth limits

    @app.exception_handler(StoreUnavailableError)
    async def _store_unavailable(_request, exc: StoreUnavailableError):
        return problems.problem_response(
            problems.ProblemError(
                503,
                "store_unavailable",
                "Service unavailable",
                detail=str(exc),
                # API-06: a passing failure is worth retrying soon; others need an operator.
                headers={"Retry-After": str(RETRY_AFTER_S)} if exc.transient else None,
            )
        )

    app.include_router(events_router)
    app.include_router(tickets_router)
    app.include_router(transfers_router)
    app.include_router(transfer_requests_router)
    app.include_router(gate_router)
    app.include_router(gate_ticket_list_router)
    app.include_router(linked_data_router)
    app.include_router(reports_router)
    app.include_router(chain_status_router)
    return app


app = create_app()
