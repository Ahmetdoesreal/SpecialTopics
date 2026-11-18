"""DATA-08: concurrent gates. One nonce is accepted once; two gates and one ticket
give one entry. Threads share only the store, as API workers share Oxigraph."""

from __future__ import annotations

import threading
from datetime import UTC, datetime

import pytest
from campus_tickets_data import CheckInLog, NonceStore, ProvenanceLog, TicketStore
from campus_tickets_model.iri import event_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

NOW = 1_810_317_600
EVENT = "spring-fest-2027"
MINT, ASSIGN = "aa" * 32, "bb" * 32
TICKET = f"{MINT}:0"
ALICE = "02" + "11" * 32
ORG = URIRef("https://campus-tickets.example/org/music-club")
AT = datetime.fromtimestamp(NOW + 5, UTC)


def race(workers, job):
    """Run ``job(i)`` in ``workers`` threads released together; results in any order."""
    barrier = threading.Barrier(workers)
    results, errors = [], []

    def run(index):
        try:
            barrier.wait()
            results.append(job(index))
        except Exception as exc:  # noqa: BLE001 -- reported below
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    return results


@pytest.fixture
def store() -> TicketStore:
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(MINT, range(3), organizer=ORG, event=event_iri(EVENT))
    log.record_move(
        "assignment", ASSIGN, mint_outpoint=TICKET, spent=TICKET, vout=0, holder_pubkey=ALICE
    )
    return store


def consume(nonces, issued):
    return nonces.consume(
        issued.nonce,
        event_id=issued.event_id,
        gate_id=issued.gate_id,
        issued_at=issued.issued_at,
        expires_at=issued.expires_at,
        now=NOW + 5,
    )


@pytest.mark.parametrize("workers", [2, 16])
def test_one_replayed_response_is_accepted_once(store, workers):
    issued = NonceStore(store).issue(EVENT, "north-1", now=NOW)
    # The same signed response arrives at many workers at once (a replayed QR).
    results = race(workers, lambda _i: consume(NonceStore(store), issued))
    assert sorted(r.accepted for r in results) == [False] * (workers - 1) + [True]
    assert {r.reason for r in results if not r.accepted} <= {"nonce_reused"}


def test_nonces_issued_concurrently_are_all_different(store):
    results = race(16, lambda i: NonceStore(store).issue(EVENT, f"gate-{i % 2}", now=NOW))
    assert len({r.nonce for r in results}) == 16
    assert NonceStore(store).count() == 16


def test_two_gates_one_ticket_one_entry(store):
    """The holder shows the same ticket at two gates at the same moment: each gate
    has its own challenge, so both nonces are fine, and the check-in decides."""
    nonces = NonceStore(store)
    challenges = {gate: nonces.issue(EVENT, gate, now=NOW) for gate in ("north-1", "south-2")}

    def at_gate(index):
        gate = ("north-1", "south-2")[index]
        used = consume(NonceStore(store), challenges[gate])
        entry = CheckInLog(store).record(TICKET, gate_id=gate, at=AT)
        return gate, used, entry

    results = race(2, at_gate)
    assert all(used.accepted for _gate, used, _entry in results)
    winners = [(gate, entry) for gate, _used, entry in results if entry.accepted]
    assert len(winners) == 1
    winning_gate, winning = winners[0]
    loser = next(entry for gate, _u, entry in results if gate != winning_gate)
    # The other gate shows "already used" with the first entry's gate and time.
    assert loser.check_in == winning.check_in
    assert winning.check_in.gate_id == winning_gate
    assert CheckInLog(store).count() == 1


def test_two_gates_same_nonce_only_the_issuing_gate_counts(store):
    """A response for north-1's challenge replayed at south-2 is unknown there."""
    issued = NonceStore(store).issue(EVENT, "north-1", now=NOW)

    def at_gate(index):
        gate = ("north-1", "south-2")[index]
        return gate, NonceStore(store).consume(
            issued.nonce,
            event_id=EVENT,
            gate_id=gate,
            issued_at=issued.issued_at,
            expires_at=issued.expires_at,
            now=NOW + 5,
        )

    results = dict(race(2, at_gate))
    assert results["north-1"].accepted
    assert (results["south-2"].accepted, results["south-2"].reason) == (False, "unknown_nonce")
