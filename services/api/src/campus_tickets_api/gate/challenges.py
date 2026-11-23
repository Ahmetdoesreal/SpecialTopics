"""Single-use gate challenges.

``ChallengeStore`` keeps them in memory (v1, tests). ``StoredChallenges``
(API-11) keeps them in the shared store through services/data's ``NonceStore``:
a nonce survives a restart and is single-use across every API worker.
"""

from __future__ import annotations

import os
import secrets
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass

from campus_tickets_api.gate.message import MAX_CHALLENGE_LIFETIME_S, VERSION

DEFAULT_LIFETIME_S = 60

LIFETIME_ENV = "CAMPUS_TICKETS_GATE_CHALLENGE_S"


def lifetime_from_env(environ: Mapping[str, str] | None = None) -> int:
    """Challenge lifetime in seconds from ``CAMPUS_TICKETS_GATE_CHALLENGE_S`` (GATE-13;
    end-to-end tests shorten it), else ``DEFAULT_LIFETIME_S``."""
    raw = (os.environ if environ is None else environ).get(LIFETIME_ENV, "").strip()
    if not raw:
        return DEFAULT_LIFETIME_S
    if not raw.isdigit() or not 0 < int(raw) <= MAX_CHALLENGE_LIFETIME_S:
        raise ValueError(
            f"{LIFETIME_ENV} must be 1..{MAX_CHALLENGE_LIFETIME_S} seconds, got {raw!r}"
        )
    return int(raw)


@dataclass
class _Issued:
    event_id: str
    gate_id: str
    issued_at: int
    expires_at: int
    used: bool = False


class ChallengeStore:
    """Issues nonces and consumes each at most once."""

    def __init__(
        self,
        *,
        lifetime_s: int = DEFAULT_LIFETIME_S,
        token: Callable[[], str] = lambda: secrets.token_hex(32),
    ) -> None:
        if not 0 < lifetime_s <= MAX_CHALLENGE_LIFETIME_S:
            raise ValueError(f"lifetime must be 1..{MAX_CHALLENGE_LIFETIME_S} seconds")
        self.lifetime_s = lifetime_s
        self._token = token
        self._issued: dict[str, _Issued] = {}
        self._lock = threading.Lock()

    def issue(self, event_id: str, gate_id: str, now: int) -> dict:
        with self._lock:
            self._forget_expired(now)
            nonce = self._token()
            while nonce in self._issued:
                nonce = self._token()
            record = _Issued(event_id, gate_id, now, now + self.lifetime_s)
            self._issued[nonce] = record
        return {
            "v": VERSION,
            "type": "gate-challenge",
            "event_id": event_id,
            "gate_id": gate_id,
            "nonce": nonce,
            "issued_at": record.issued_at,
            "expires_at": record.expires_at,
        }

    def consume(self, response: dict, now: int | None = None) -> str | None:
        """Mark the response's nonce used; returns None or a rejection reason.

        The nonce must have been issued by this store for the same event, gate
        and times. A matched nonce is burned even if a later check fails, so a
        nonce can never be tried twice.
        """
        with self._lock:
            record = self._issued.get(response["nonce"])
            if record is None or (
                record.event_id,
                record.gate_id,
                record.issued_at,
                record.expires_at,
            ) != (
                response["event_id"],
                response["gate_id"],
                response["issued_at"],
                response["expires_at"],
            ):
                return "unknown_nonce"
            if record.used:
                return "nonce_reused"
            record.used = True
            return None

    def _forget_expired(self, now: int) -> None:
        # Used or not, an expired nonce fails the expiry check first; keep a
        # grace period so a late replay still reads as expired, not unknown.
        cutoff = now - MAX_CHALLENGE_LIFETIME_S
        for nonce in [n for n, r in self._issued.items() if r.expires_at < cutoff]:
            del self._issued[nonce]

    def __len__(self) -> int:
        return len(self._issued)


class StoredChallenges:
    """Same interface as ``ChallengeStore``, backed by ``NonceStore`` (DATA-08)."""

    PURGE_EVERY = 64  # issues between sweeps of long-expired nonces

    def __init__(self, nonces, *, lifetime_s: int = DEFAULT_LIFETIME_S) -> None:
        if not 0 < lifetime_s <= MAX_CHALLENGE_LIFETIME_S:
            raise ValueError(f"lifetime must be 1..{MAX_CHALLENGE_LIFETIME_S} seconds")
        self.nonces = nonces
        self.lifetime_s = lifetime_s
        self._issued = 0
        self._lock = threading.Lock()

    def issue(self, event_id: str, gate_id: str, now: int) -> dict:
        issued = self.nonces.issue(event_id, gate_id, now=now, lifetime_s=self.lifetime_s)
        with self._lock:
            self._issued += 1
            sweep = self._issued % self.PURGE_EVERY == 0
        if sweep:
            self.nonces.purge(now=now)
        challenge = issued.challenge()
        challenge["v"] = VERSION
        return challenge

    def consume(self, response: dict, now: int | None = None) -> str | None:
        result = self.nonces.consume(
            response["nonce"],
            event_id=response["event_id"],
            gate_id=response["gate_id"],
            issued_at=response["issued_at"],
            expires_at=response["expires_at"],
            now=response["issued_at"] if now is None else now,
        )
        return result.reason

    def __len__(self) -> int:
        return self.nonces.count()
