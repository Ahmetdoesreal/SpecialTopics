"""Mint jobs: draft -> minting -> minted, one ticket per seat.

``start`` checks and claims the event synchronously (so a second request gets a
409 at once); ``run`` does the chain work and is scheduled after the 202
response. The job moves pending -> broadcast -> confirmed, or to failed, in
which case the event goes back to draft and no tickets are created.

Idempotency (API-05): the chain must never mint an event twice.

* A request with an ``Idempotency-Key`` that names the event's current job gets
  that job back (202), whatever its state, instead of a 409.
* If the confirmation wait times out or the node is unreachable (ChainError
  code ``timeout`` / ``unavailable``) the job stays ``broadcast`` and the event
  ``minting``: the transaction may still confirm. The next mint request resumes
  waiting on the same txid; it never broadcasts a second transaction. A
  transaction the chain dropped or conflicted fails the job as before.
* Recording tickets and the PROV-O mint graph is repeatable: existing tickets
  are kept and an identical mint graph is not written twice.
"""

from __future__ import annotations

import copy
import logging
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from campus_tickets_model.iri import event_iri
from rdflib import URIRef

from campus_tickets_api.chain import ChainClient, ChainError
from campus_tickets_api.events.jsonld import ORGANIZER_IRI
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.tickets.repository import InMemoryTicketRepository

log = logging.getLogger(__name__)

MintJob = dict[str, Any]
PUBLIC_FIELDS = ("event_id", "status", "ticket_count", "txid")
# ChainError codes from wait_confirmed that mean "not confirmed yet", not "gone".
RESUMABLE = ("timeout", "unavailable")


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
        *,
        provenance: Any = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.events = events
        self.tickets = tickets
        self.chain = chain
        self.provenance = provenance
        self.clock = clock
        self._jobs: dict[str, MintJob] = {}
        self._running: set[str] = set()
        self._lock = threading.Lock()

    @staticmethod
    def _public(job: MintJob) -> MintJob:
        return {key: copy.deepcopy(job[key]) for key in PUBLIC_FIELDS}

    def job(self, event_id: str) -> MintJob | None:
        with self._lock:
            job = self._jobs.get(event_id)
            return self._public(job) if job else None

    def _set(self, event_id: str, **fields: Any) -> None:
        with self._lock:
            self._jobs[event_id].update(fields)

    def start(self, event_id: str, idempotency_key: str | None = None) -> MintJob:
        """Claim a draft event for minting, replay a keyed request or resume a broadcast.

        Raises EventNotFoundError / EventNotMintableError.
        """
        with self._lock:
            event = self.events.get(event_id)
            job = self._jobs.get(event_id)
            if job is not None and idempotency_key and job["idempotency_key"] == idempotency_key:
                return self._public(job)
            if (
                job is not None
                and event["status"] == "minting"
                and job["status"] == "broadcast"
                and event_id not in self._running
            ):
                return self._public(job)  # resumed by run()
            if event["status"] != "draft":
                raise EventNotMintableError(event_id, event["status"])
            self.events.set_status(event_id, "minting")
            job = {
                "event_id": event_id,
                "status": "pending",
                "ticket_count": event["capacity"],
                "txid": None,
                "idempotency_key": idempotency_key,
            }
            self._jobs[event_id] = job
            return self._public(job)

    def _claim(self, event_id: str) -> MintJob | None:
        with self._lock:
            job = self._jobs.get(event_id)
            if job is None or job["status"] not in ("pending", "broadcast"):
                return None
            if event_id in self._running:
                return None
            self._running.add(event_id)
            return copy.deepcopy(job)

    def run(self, event_id: str) -> MintJob:
        """Do the chain work of a pending job, or resume a broadcast one."""
        job = self._claim(event_id)
        if job is None:
            current = self.job(event_id)
            if current is None or current["status"] in ("pending", "broadcast"):
                raise ValueError(f"no runnable mint job for {event_id}")
            return current  # already finished: nothing to do
        try:
            return self._run(event_id, job)
        finally:
            with self._lock:
                self._running.discard(event_id)

    def _run(self, event_id: str, job: MintJob) -> MintJob:
        txid = job["txid"]
        if txid is None:
            try:
                minted = self.chain.mint(event_id, job["ticket_count"])
            except ChainError as exc:
                log.warning("mint for %s failed: %s", event_id, exc)
                self._set(event_id, status="failed")
                self.events.set_status(event_id, "draft")
                self.events.clear_mint_txid(event_id)
                return self.job(event_id)
            txid = minted.txid
            self._set(event_id, status="broadcast", txid=txid)
            self.events.set_status(event_id, "minting", mint_txid=txid)
        try:
            self.chain.wait_confirmed(txid)
        except ChainError as exc:
            if exc.code in RESUMABLE:
                # Still in flight: keep the job broadcast so a retry waits on this txid.
                log.warning("mint %s for %s not confirmed yet: %s", txid, event_id, exc)
                return self.job(event_id)
            # Dropped or conflicted: nothing was minted; back to draft (txid kept on the job).
            log.warning("mint %s for %s failed after broadcast: %s", txid, event_id, exc)
            self._set(event_id, status="failed")
            self.events.set_status(event_id, "draft")
            self.events.clear_mint_txid(event_id)
            return self.job(event_id)
        for vout in range(job["ticket_count"]):
            outpoint = f"{txid}:{vout}"
            if self.tickets.find(outpoint) is None:
                self.tickets.add(ticket_id=outpoint, event_id=event_id)
        self._record(event_id, txid, job["ticket_count"])
        self.events.set_status(event_id, "minted")
        self._set(event_id, status="confirmed")
        return self.job(event_id)

    def _record(self, event_id: str, txid: str, count: int) -> None:
        if self.provenance is None:
            return
        self.provenance.record_mint(
            txid,
            range(count),
            organizer=URIRef(ORGANIZER_IRI),
            event=event_iri(event_id),
            at=datetime.fromtimestamp(self.clock(), UTC),
        )
