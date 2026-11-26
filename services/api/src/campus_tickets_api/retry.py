"""Retries with backoff for calls to the store and the node (API-06).

A ``RetryPolicy`` repeats a call that failed in a way worth repeating: the
caller says which failures those are. Between attempts it waits
``base_delay_s * 2**n`` (at most ``max_delay_s``), each wait cut to a random
part of itself ("full jitter") so that clients failing together do not retry
together. It never runs past ``deadline_s`` from the first attempt: a request
that would wait longer than the time left gives up and raises the last error.

Only calls that are safe to repeat are retried: reads, and writes the server
cannot have received (the connection was refused). A write whose outcome is
unknown is not repeated here; the caller has to find out what happened.
"""

from __future__ import annotations

import logging
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TypeVar

log = logging.getLogger(__name__)

T = TypeVar("T")


@dataclass(frozen=True)
class RetryPolicy:
    attempts: int = 3
    base_delay_s: float = 0.1
    max_delay_s: float = 1.0
    deadline_s: float = 5.0
    sleep: Callable[[float], None] = field(default=time.sleep, repr=False, compare=False)
    monotonic: Callable[[], float] = field(default=time.monotonic, repr=False, compare=False)
    jitter: Callable[[], float] = field(default=random.random, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self.attempts < 1:
            raise ValueError("a retry policy needs at least one attempt")
        if self.base_delay_s < 0 or self.max_delay_s < 0 or self.deadline_s < 0:
            raise ValueError("delays and the deadline cannot be negative")

    def delay(self, retry: int) -> float:
        """The wait before retry number ``retry`` (0 for the first retry)."""
        ceiling = min(self.max_delay_s, self.base_delay_s * 2**retry)
        return ceiling * self.jitter()

    def call(self, operation: Callable[[], T], *, retry_on: Callable[[Exception], bool]) -> T:
        """Run ``operation``; repeat it while it raises an error ``retry_on`` accepts."""
        start = self.monotonic()
        for attempt in range(self.attempts):
            try:
                return operation()
            except Exception as exc:
                if attempt + 1 >= self.attempts or not retry_on(exc):
                    raise
                wait = self.delay(attempt)
                if self.monotonic() + wait - start > self.deadline_s:
                    raise
                log.info("retrying after %s (attempt %d): %.3fs", exc, attempt + 1, wait)
                self.sleep(wait)
        raise AssertionError("unreachable")  # pragma: no cover


NO_RETRY = RetryPolicy(attempts=1)
