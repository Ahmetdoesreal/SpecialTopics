"""DATA-08: single-use gate nonces in the store."""

from __future__ import annotations

import itertools

import pytest
from campus_tickets_data import NonceStore, TicketStore, nonce_iri
from campus_tickets_model.rdf import CT
from rdflib import RDF

NOW = 1_810_317_600
GATE = {"event_id": "spring-fest-2027", "gate_id": "north-1"}


@pytest.fixture
def store() -> TicketStore:
    return TicketStore()


@pytest.fixture
def nonces(store) -> NonceStore:
    return NonceStore(store)


def answer(issued, **changes):
    fields = {
        "event_id": issued.event_id,
        "gate_id": issued.gate_id,
        "issued_at": issued.issued_at,
        "expires_at": issued.expires_at,
        "now": issued.issued_at + 5,
    }
    return {**fields, **changes}


def test_issue_stores_the_challenge(store, nonces):
    issued = nonces.issue(**GATE, now=NOW)
    assert (issued.issued_at, issued.expires_at) == (NOW, NOW + 60)
    assert issued.challenge() == {
        "v": 1,
        "type": "gate-challenge",
        **GATE,
        "nonce": issued.nonce,
        "issued_at": NOW,
        "expires_at": NOW + 60,
    }
    assert nonces.get(issued.nonce) == issued
    graph = store.get_graph(str(nonce_iri(issued.nonce)))
    assert (nonce_iri(issued.nonce), RDF.type, CT.GateNonce) in graph
    assert not nonces.is_consumed(issued.nonce)


def test_a_nonce_is_accepted_once(nonces):
    issued = nonces.issue(**GATE, now=NOW)
    first = nonces.consume(issued.nonce, **answer(issued))
    assert (first.accepted, first.reason, first.consumed_at) == (True, None, NOW + 5)
    again = nonces.consume(issued.nonce, **answer(issued, now=NOW + 9))
    assert (again.accepted, again.reason, again.consumed_at) == (False, "nonce_reused", NOW + 5)
    assert nonces.is_consumed(issued.nonce)


@pytest.mark.parametrize(
    "change",
    [
        {"event_id": "other-event"},
        {"gate_id": "south-2"},
        {"issued_at": NOW - 1},
        {"expires_at": NOW + 120},
        {"gate_id": "bad gate"},
        {"issued_at": "1810317600"},
    ],
)
def test_a_nonce_issued_for_something_else_is_unknown(nonces, change):
    issued = nonces.issue(**GATE, now=NOW)
    result = nonces.consume(issued.nonce, **answer(issued, **change))
    assert (result.accepted, result.reason) == (False, "unknown_nonce")
    # A mismatched answer does not burn the nonce for the real one.
    assert nonces.consume(issued.nonce, **answer(issued)).accepted


def test_a_nonce_never_issued_is_unknown(nonces):
    result = nonces.consume("ab" * 32, event_id="e", gate_id="g", issued_at=1, expires_at=2, now=1)
    assert (result.accepted, result.reason) == (False, "unknown_nonce")


@pytest.mark.parametrize("nonce", ["", "AB" * 32, "ab" * 31, "zz" * 32])
def test_malformed_nonces_are_refused(nonces, nonce):
    with pytest.raises(ValueError):
        nonces.consume(nonce, event_id="e", gate_id="g", issued_at=1, expires_at=2, now=1)


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"lifetime_s": 0}, "lifetime"),
        ({"lifetime_s": 121}, "lifetime"),
        ({"now": -1}, "now"),
        ({"event_id": "a b"}, "event_id"),
    ],
)
def test_issue_checks_its_input(nonces, kwargs, message):
    with pytest.raises(ValueError, match=message):
        nonces.issue(**{**GATE, "now": NOW, **kwargs})


def test_a_colliding_nonce_is_drawn_again(store):
    draws = itertools.chain(["ab" * 32, "ab" * 32], itertools.repeat("cd" * 32))
    nonces = NonceStore(store, token=lambda: next(draws))
    first = nonces.issue(**GATE, now=NOW)
    second = nonces.issue(**GATE, now=NOW + 1)
    assert (first.nonce, second.nonce) == ("ab" * 32, "cd" * 32)
    assert nonces.get("ab" * 32).issued_at == NOW  # the first one was not overwritten


def test_a_store_that_only_collides_gives_up(store):
    nonces = NonceStore(store, token=lambda: "ab" * 32)
    nonces.issue(**GATE, now=NOW)
    with pytest.raises(RuntimeError):
        nonces.issue(**GATE, now=NOW)


def test_used_nonces_survive_a_restart(tmp_path):
    path = tmp_path / "oxigraph"
    first = TicketStore(path)
    issued = NonceStore(first).issue(**GATE, now=NOW)
    assert NonceStore(first).consume(issued.nonce, **answer(issued)).accepted
    first.flush()
    del first
    reopened = NonceStore(TicketStore(path))
    assert reopened.consume(issued.nonce, **answer(issued)).reason == "nonce_reused"


def test_purge_keeps_a_grace_period(nonces):
    old = nonces.issue(**GATE, now=NOW)
    recent = nonces.issue(**GATE, now=NOW + 1000)
    assert nonces.count() == 2
    assert nonces.purge(now=old.expires_at + 120) == 0  # still within the grace period
    assert nonces.purge(now=old.expires_at + 121) == 1
    assert nonces.get(old.nonce) is None
    assert nonces.get(recent.nonce) == recent
    assert nonces.count() == 1
