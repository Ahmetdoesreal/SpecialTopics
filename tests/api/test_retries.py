"""API-06: the retry policy, and which store requests are repeated."""

from __future__ import annotations

import io
import socket
import urllib.error

import pytest
from campus_tickets_api.retry import NO_RETRY, RetryPolicy
from campus_tickets_api.storage import store_from_env
from campus_tickets_api.storage.sparql_http import SparqlHttpStore, StoreUnavailableError


class Clock:
    """A fake clock: ``sleep`` moves ``monotonic`` forward and records the wait."""

    def __init__(self) -> None:
        self.now = 0.0
        self.waits: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.now += seconds


def policy(clock: Clock, **kwargs) -> RetryPolicy:
    defaults = {"sleep": clock.sleep, "monotonic": clock.monotonic, "jitter": lambda: 1.0}
    return RetryPolicy(**{**defaults, **kwargs})


class Flaky:
    def __init__(self, failures: list[Exception], result="ok") -> None:
        self.failures = list(failures)
        self.calls = 0
        self.result = result

    def __call__(self):
        self.calls += 1
        if self.failures:
            raise self.failures.pop(0)
        return self.result


def always(_exc: Exception) -> bool:
    return True


# --- The policy ----------------------------------------------------------------


def test_a_passing_failure_is_retried_until_it_works():
    clock = Clock()
    call = Flaky([OSError("a"), OSError("b")])
    assert policy(clock, attempts=3).call(call, retry_on=always) == "ok"
    assert call.calls == 3
    assert clock.waits == [0.1, 0.2]


def test_the_last_error_is_raised_when_attempts_run_out():
    clock = Clock()
    call = Flaky([OSError("a"), OSError("b"), OSError("c")])
    with pytest.raises(OSError, match="c"):
        policy(clock, attempts=3).call(call, retry_on=always)
    assert call.calls == 3


def test_an_error_the_caller_does_not_accept_is_raised_at_once():
    clock = Clock()
    call = Flaky([ValueError("bad input")])
    with pytest.raises(ValueError):
        policy(clock).call(call, retry_on=lambda exc: isinstance(exc, OSError))
    assert call.calls == 1 and clock.waits == []


def test_waits_double_up_to_the_ceiling():
    clock = Clock()
    p = policy(clock, base_delay_s=0.5, max_delay_s=2.0, deadline_s=100)
    assert [p.delay(n) for n in range(5)] == [0.5, 1.0, 2.0, 2.0, 2.0]


def test_jitter_shortens_each_wait():
    p = RetryPolicy(base_delay_s=1.0, max_delay_s=8.0, jitter=lambda: 0.25)
    assert p.delay(2) == 1.0


def test_no_retry_past_the_deadline():
    clock = Clock()
    call = Flaky([OSError("a")] * 10)
    p = policy(clock, attempts=10, base_delay_s=1.0, max_delay_s=1.0, deadline_s=2.5)
    with pytest.raises(OSError):
        p.call(call, retry_on=always)
    assert sum(clock.waits) <= 2.5
    assert call.calls == 3


def test_no_retry_policy_tries_once():
    call = Flaky([OSError("a")])
    with pytest.raises(OSError):
        NO_RETRY.call(call, retry_on=always)
    assert call.calls == 1


@pytest.mark.parametrize(
    "kwargs", [{"attempts": 0}, {"base_delay_s": -1}, {"max_delay_s": -1}, {"deadline_s": -1}]
)
def test_a_policy_must_make_sense(kwargs):
    with pytest.raises(ValueError):
        RetryPolicy(**kwargs)


# --- The store -----------------------------------------------------------------


class Response:
    def __init__(self, body: bytes) -> None:
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return self.body


ASK_TRUE = b'{"head": {}, "boolean": true}'


def http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("http://oxigraph:7878", code, "x", {}, io.BytesIO(b"busy"))


REFUSED = urllib.error.URLError(ConnectionRefusedError(111, "refused"))
TIMED_OUT = urllib.error.URLError(TimeoutError("timed out"))


class Opener:
    """Fails with the given errors, then answers ``body``; records each request."""

    def __init__(self, failures, body=ASK_TRUE) -> None:
        self.failures = list(failures)
        self.body = body
        self.paths: list[str] = []
        self.timeouts: list[float] = []

    def __call__(self, request, timeout):
        self.paths.append(request.full_url.rsplit("/", 1)[1])
        self.timeouts.append(timeout)
        if self.failures:
            raise self.failures.pop(0)
        return Response(self.body)


def store(opener, clock=None, **kwargs) -> SparqlHttpStore:
    clock = clock or Clock()
    return SparqlHttpStore(
        "http://oxigraph:7878", opener=opener, retry=policy(clock, **kwargs), timeout=3
    )


@pytest.mark.parametrize(
    "failure", [REFUSED, TIMED_OUT, http_error(502), http_error(503), http_error(504)]
)
def test_a_query_is_repeated_after_a_passing_failure(failure):
    opener = Opener([failure])
    assert store(opener).ask("ASK { ?s ?p ?o }") is True
    assert opener.paths == ["query", "query"]
    assert opener.timeouts == [3, 3]


@pytest.mark.parametrize("code", [400, 401, 404, 500])
def test_a_query_the_server_refuses_is_not_repeated(code):
    opener = Opener([http_error(code)])
    with pytest.raises(StoreUnavailableError) as raised:
        store(opener).ask("ASK { ?s ?p ?o }")
    assert raised.value.transient is False
    assert opener.paths == ["query"]


def test_an_update_is_repeated_only_when_the_server_never_got_it():
    opener = Opener([REFUSED, REFUSED], body=b"")
    store(opener).update("CLEAR ALL")
    assert opener.paths == ["update"] * 3


@pytest.mark.parametrize("failure", [TIMED_OUT, http_error(503), http_error(504)])
def test_an_update_that_may_have_been_applied_is_reported_not_repeated(failure):
    opener = Opener([failure], body=b"")
    with pytest.raises(StoreUnavailableError) as raised:
        store(opener).update("CLEAR ALL")
    assert raised.value.sent is True
    assert opener.paths == ["update"]


def test_a_store_that_stays_down_fails_after_its_attempts():
    opener = Opener([REFUSED] * 5)
    clock = Clock()
    with pytest.raises(StoreUnavailableError, match="unreachable") as raised:
        store(opener, clock, attempts=3).ask("ASK {}")
    assert raised.value.transient and not raised.value.sent
    assert len(opener.paths) == 3
    assert len(clock.waits) == 2


def test_a_closed_port_is_a_refused_connection():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        closed_port = probe.getsockname()[1]
    clock = Clock()
    down = SparqlHttpStore(
        f"http://127.0.0.1:{closed_port}", timeout=1, retry=policy(clock, attempts=2)
    )
    with pytest.raises(StoreUnavailableError) as raised:
        down.update("CLEAR ALL")
    assert raised.value.sent is False
    assert len(clock.waits) == 1  # refused: tried again once


def test_the_environment_sets_timeout_and_attempts():
    chosen = store_from_env(
        {"OXIGRAPH_URL": "http://ox:7878", "OXIGRAPH_TIMEOUT_S": "2.5", "OXIGRAPH_ATTEMPTS": "5"}
    )
    assert chosen.timeout == 2.5
    assert chosen.retry.attempts == 5
    default = store_from_env({"OXIGRAPH_URL": "http://ox:7878"})
    assert (default.timeout, default.retry.attempts) == (10, 3)
