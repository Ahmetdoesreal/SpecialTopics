"""Mint jobs: draft -> minting -> minted, one ticket per seat.

``start`` checks and claims the event synchronously (so a second request gets a
409 at once); ``run`` does the chain work and is scheduled after the 202
response. The job moves pending -> broadcast -> confirmed, or to failed, in
which case the event goes back to draft and no tickets are created.
"""

from __future__ import annotations

import copy
import logging
import threading
from typing import Any

from campus_tickets_api.chain import ChainClient, ChainError
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.tickets.repository import InMemoryTicketRepository

log = logging.getLogger(__name__)

MintJob = dict[str, Any]


class EventNotMintableError(Exception):
    def __init__(self, event_id: str, status: str) -> None:
        super().__init__(f"event {event_id} is {status}; only draft events can be minted")
        self.status = status


class MintService:
    def __init__(
        self,
        events: InMemoryEventRepository,
        tickets: InMemoryTicketRepository,
        chain: ChainClient,
    ) -> None:
        self.events = events
        self.tickets = tickets
        self.chain = chain
        self._jobs: dict[str, MintJob] = {}
        self._lock = threading.Lock()

    def job(self, event_id: str) -> MintJob | None:
        with self._lock:
            job = self._jobs.get(event_id)
            return copy.deepcopy(job) if job else None

    def _set(self, event_id: str, **fields: Any) -> None:
        with self._lock:
            self._jobs[event_id].update(fields)

    def start(self, event_id: str) -> MintJob:
        """Claim a draft event for minting; raises EventNotFoundError / EventNotMintableError."""
        with self._lock:
            event = self.events.get(event_id)
            if event["status"] != "draft":
                raise EventNotMintableError(event_id, event["status"])
            self.events.set_status(event_id, "minting")
            job = {
                "event_id": event_id,
                "status": "pending",
                "ticket_count": event["capacity"],
                "txid": None,
            }
            self._jobs[event_id] = job
            return copy.deepcopy(job)

    def run(self, event_id: str) -> MintJob:
        job = self.job(event_id)
        if job is None or job["status"] != "pending":
            raise ValueError(f"no pending mint job for {event_id}")
        try:
            minted = self.chain.mint(event_id, job["ticket_count"])
            self._set(event_id, status="broadcast", txid=minted.txid)
            self.events.set_status(event_id, "minting", mint_txid=minted.txid)
            self.chain.wait_confirmed(minted.txid)
        except ChainError as exc:
            log.warning("mint for %s failed: %s", event_id, exc)
            self._set(event_id, status="failed")
            self.events.set_status(event_id, "draft")
            self.events.clear_mint_txid(event_id)
            return self.job(event_id)
        for outpoint in minted.outpoints():
            self.tickets.add(ticket_id=outpoint, event_id=event_id)
        self.events.set_status(event_id, "minted")
        self._set(event_id, status="confirmed")
        return self.job(event_id)
