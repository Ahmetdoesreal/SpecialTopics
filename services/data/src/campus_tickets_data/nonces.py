"""Single-use gate nonces in the store (DATA-08).

Every gate challenge (contracts/gate-message-v1.md) carries a nonce that may be
answered once. Kept in memory (API v1) a nonce is lost on restart and is not
shared between API workers, so two workers could each accept it once. Here each
nonce is its own named graph, ``/nonce/{nonce}``, in the shared Oxigraph store:

    /nonce/{nonce}   ct:GateNonce
      ct:nonce, ct:eventId, ct:gateId, ct:issuedAt, ct:expiresAt  (Unix seconds)
      ct:issueAttempt                                             (who wrote it)
      ct:consumedAttempt, ct:consumedAt                         (once answered)

Issuing inserts only into a still-empty graph (a colliding nonce is drawn again).
Consuming is one SPARQL update that adds ``ct:consumedAttempt`` only if the
issued fields match and no attempt is there yet; the caller then reads back
whose attempt was stored. Oxigraph runs each update as one transaction, so of
any number of gates or workers racing for a nonce exactly one is accepted.
"""

from __future__ import annotations

import re
import secrets
from collections.abc import Callable
from dataclasses import dataclass

from campus_tickets_model.jsonld import BASE_IRI
from campus_tickets_model.rdf import CT, new_graph, serialize
from rdflib import RDF, Literal, URIRef
from rdflib.namespace import XSD

from campus_tickets_data.store import TicketStore

MAX_CHALLENGE_LIFETIME_S = 120  # contracts/gate-message-v1.md section 1
_NONCE = re.compile(r"^[0-9a-f]{64}$")
_SLUG = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PREFIX = "PREFIX ct: <https://campus-tickets.example/ns#>\n"
_MAX_DRAWS = 8


def nonce_iri(nonce: str) -> URIRef:
    if not isinstance(nonce, str) or not _NONCE.fullmatch(nonce):
        raise ValueError(f"nonce must be 64 lower-case hex, got {nonce!r}")
    return URIRef(f"{BASE_IRI}nonce/{nonce}")


@dataclass(frozen=True)
class IssuedNonce:
    nonce: str
    event_id: str
    gate_id: str
    issued_at: int
    expires_at: int

    def challenge(self) -> dict:
        """The gate-challenge QR payload (format v1)."""
        return {
            "v": 1,
            "type": "gate-challenge",
            "event_id": self.event_id,
            "gate_id": self.gate_id,
            "nonce": self.nonce,
            "issued_at": self.issued_at,
            "expires_at": self.expires_at,
        }


@dataclass(frozen=True)
class ConsumeResult:
    accepted: bool
    reason: str | None  # None, "unknown_nonce" or "nonce_reused"
    consumed_at: int | None = None


def _int(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a non-negative integer (Unix seconds)")
    return value


def _slug(value: str, name: str) -> str:
    if not isinstance(value, str) or not _SLUG.fullmatch(value):
        raise ValueError(f"{name} must be a slug, got {value!r}")
    return value


class NonceStore:
    """Issue and consume gate nonces; safe across threads, workers and restarts."""

    def __init__(
        self,
        store: TicketStore,
        *,
        token: Callable[[], str] = lambda: secrets.token_hex(32),
    ) -> None:
        self.store = store
        self._token = token

    # --- issue -----------------------------------------------------------------

    def issue(self, event_id: str, gate_id: str, *, now: int, lifetime_s: int = 60) -> IssuedNonce:
        _slug(event_id, "event_id")
        _slug(gate_id, "gate_id")
        _int(now, "now")
        if not 0 < lifetime_s <= MAX_CHALLENGE_LIFETIME_S:
            raise ValueError(f"lifetime must be 1..{MAX_CHALLENGE_LIFETIME_S} seconds")
        for _ in range(_MAX_DRAWS):
            issued = IssuedNonce(self._token(), event_id, gate_id, now, now + lifetime_s)
            if self._insert_new(issued):
                return issued
        raise RuntimeError("could not draw an unused nonce")

    def _insert_new(self, issued: IssuedNonce) -> bool:
        """Insert unless the nonce exists; True only if *this* call wrote it (an
        identical earlier challenge with the same nonce does not count)."""
        node = nonce_iri(issued.nonce)
        attempt = secrets.token_hex(16)
        graph = new_graph()
        graph.add((node, RDF.type, CT.GateNonce))
        graph.add((node, CT.nonce, Literal(issued.nonce)))
        graph.add((node, CT.eventId, Literal(issued.event_id)))
        graph.add((node, CT.gateId, Literal(issued.gate_id)))
        graph.add((node, CT.issuedAt, Literal(issued.issued_at, datatype=XSD.integer)))
        graph.add((node, CT.expiresAt, Literal(issued.expires_at, datatype=XSD.integer)))
        graph.add((node, CT.issueAttempt, Literal(attempt)))
        self.store.update(
            f"INSERT {{ GRAPH <{node}> {{\n{serialize(graph, 'nt')}}} }}\n"
            f"WHERE {{ FILTER NOT EXISTS {{ GRAPH <{node}> {{ ?s ?p ?o }} }} }}"
        )
        rows = self.store.select(
            _PREFIX + f"SELECT ?a WHERE {{ GRAPH <{node}> {{ <{node}> ct:issueAttempt ?a }} }}"
        )
        return [row["a"] for row in rows] == [attempt]

    # --- read --------------------------------------------------------------------

    def _row(self, nonce: str) -> dict | None:
        node = nonce_iri(nonce)
        rows = self.store.select(
            _PREFIX
            + "SELECT ?event ?gate ?issued ?expires ?attempt ?at WHERE {\n"
            + f"  GRAPH <{node}> {{ <{node}> ct:eventId ?event ; ct:gateId ?gate ;\n"
            + "    ct:issuedAt ?issued ; ct:expiresAt ?expires .\n"
            + f"    OPTIONAL {{ <{node}> ct:consumedAttempt ?attempt ; ct:consumedAt ?at }} }}\n"
            + "} LIMIT 1"
        )
        return rows[0] if rows else None

    def get(self, nonce: str) -> IssuedNonce | None:
        row = self._row(nonce)
        if row is None:
            return None
        return IssuedNonce(
            nonce, row["event"], row["gate"], int(row["issued"]), int(row["expires"])
        )

    def is_consumed(self, nonce: str) -> bool:
        row = self._row(nonce)
        return row is not None and row["attempt"] is not None

    # --- consume -------------------------------------------------------------------

    def consume(
        self,
        nonce: str,
        *,
        event_id: str,
        gate_id: str,
        issued_at: int,
        expires_at: int,
        now: int,
    ) -> ConsumeResult:
        """Use the nonce once. Not the expiry check: the gate checks time first.

        ``unknown_nonce`` if it was not issued here for exactly this event, gate and
        times; ``nonce_reused`` if someone consumed it before. A matching nonce is
        burned by the first attempt, even if the caller's later checks fail.
        """
        node = nonce_iri(nonce)
        _int(now, "now")
        if not (
            isinstance(event_id, str)
            and _SLUG.fullmatch(event_id)
            and isinstance(gate_id, str)
            and _SLUG.fullmatch(gate_id)
            and isinstance(issued_at, int)
            and isinstance(expires_at, int)
        ):
            return ConsumeResult(False, "unknown_nonce")
        attempt = secrets.token_hex(16)
        self.store.update(
            _PREFIX
            + f"INSERT {{ GRAPH <{node}> {{ <{node}> ct:consumedAttempt {_lit(attempt)} ;\n"
            + f"    ct:consumedAt {now} }} }}\n"
            + f"WHERE {{ GRAPH <{node}> {{ <{node}> ct:eventId {_lit(event_id)} ;\n"
            + f"    ct:gateId {_lit(gate_id)} ; ct:issuedAt {issued_at} ;\n"
            + f"    ct:expiresAt {expires_at} .\n"
            + f"  FILTER NOT EXISTS {{ <{node}> ct:consumedAttempt ?any }} }} }}"
        )
        row = self._row(nonce)
        if row is None or (row["event"], row["gate"], int(row["issued"]), int(row["expires"])) != (
            event_id,
            gate_id,
            issued_at,
            expires_at,
        ):
            return ConsumeResult(False, "unknown_nonce")
        consumed_at = int(row["at"]) if row["at"] is not None else None
        if row["attempt"] == attempt:
            return ConsumeResult(True, None, consumed_at)
        return ConsumeResult(False, "nonce_reused", consumed_at)

    # --- housekeeping ----------------------------------------------------------------

    def purge(self, *, now: int, grace_s: int = MAX_CHALLENGE_LIFETIME_S) -> int:
        """Drop nonces that expired more than ``grace_s`` ago; returns how many.

        The grace period keeps a late replay reading as expired, not unknown.
        """
        cutoff = _int(now, "now") - grace_s
        rows = self.store.select(
            _PREFIX
            + "SELECT ?g WHERE { GRAPH ?g { ?n a ct:GateNonce ; ct:expiresAt ?e "
            + f"FILTER(?e < {cutoff}) }} }}"
        )
        for row in rows:
            self.store.update(f"DROP SILENT GRAPH <{row['g']}>")
        return len(rows)

    def count(self) -> int:
        rows = self.store.select(
            _PREFIX + "SELECT (COUNT(?n) AS ?c) WHERE { GRAPH ?g { ?n a ct:GateNonce } }"
        )
        return int(rows[0]["c"]) if rows else 0


def _lit(value: str) -> str:
    """A plain string literal for SPARQL; callers pass slugs or hex only."""
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'
