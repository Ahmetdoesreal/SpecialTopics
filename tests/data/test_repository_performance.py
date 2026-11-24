"""DATA-03: repository queries on a full 300-ticket event, and the same answers as before.

The ticket state used to come from one query joining every graph with every
other; it took seconds on a full event. It now comes from four narrow queries.
``ONE_QUERY`` below is that old query, kept as the reference: on a store with
every kind of history (transfers, check-ins, external spends, a second event)
both must give the same tickets.
"""

from __future__ import annotations

import hashlib
import random
import time
from datetime import UTC, datetime, timedelta

import pytest
from campus_tickets_data import (
    CheckInLog,
    ProvenanceLog,
    TicketOutputRepository,
    TicketRepository,
    TicketStore,
    UtxoSync,
)
from campus_tickets_data.repositories import PREFIXES
from campus_tickets_model.iri import Outpoint, event_iri, ticket_iri
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

ORG = URIRef("https://campus-tickets.example/org/music-club")
DOORS = datetime(2027, 5, 14, 18, tzinfo=UTC)

# Generous budgets (a CI runner is slower than a laptop); the old query took
# 6 s for one event and 8 s for one holder on the same data.
BUDGET_S = {"for_event": 0.5, "all": 1.0, "held_by": 0.1, "get": 0.1, "history": 0.25}

ONE_QUERY = (
    PREFIXES
    + """\
SELECT ?ticket ?mint ?event ?outpoint ?holder ?checkin
       (COUNT(DISTINCT ?moved) AS ?transfers)
WHERE {
  GRAPH ?mintGraph { ?ticket a schema:Ticket ; ct:mintOutpoint ?mint ; ct:forEvent ?event . }
  GRAPH ?outGraph {
    ?out prov:specializationOf ?ticket ; ct:outpoint ?outpoint .
    OPTIONAL { ?out ct:holderPubkey ?holder }
  }
  FILTER NOT EXISTS { GRAPH ?spendGraph { ?out prov:wasInvalidatedBy ?spender } }
  OPTIONAL {
    GRAPH ?moveGraph {
      ?moved prov:specializationOf ?ticket ; prov:wasGeneratedBy ?move .
      ?move a ct:Transfer .
    }
  }
  OPTIONAL { GRAPH ?gate { ?use a ct:CheckIn ; ct:ticket ?ticket ; prov:endedAtTime ?checkin } }
}
GROUP BY ?ticket ?mint ?event ?outpoint ?holder ?checkin
"""
)


def txid(*parts) -> str:
    return hashlib.sha256(repr(parts).encode()).hexdigest()


def key(n: int) -> str:
    return "02" + hashlib.sha256(str(n).encode()).hexdigest()


def fill(store: TicketStore, events: dict[str, int], *, seed: int = 3) -> dict:
    """Mint, assign, transfer (up to three times), check in and sweep tickets at random."""
    rng = random.Random(seed)
    log, gate, sync = ProvenanceLog(store), CheckInLog(store), UtxoSync(store)
    plan: dict = {"holders": {}, "mints": {}}
    for slug, size in events.items():
        mint = txid("mint", slug)
        plan["mints"][slug] = mint
        log.record_mint(mint, range(size), organizer=ORG, event=event_iri(slug), at=DOORS)
        for vout in range(size):
            ticket = f"{mint}:{vout}"
            if rng.random() < 0.1:
                continue  # never assigned
            holder, spent = rng.randrange(40), ticket
            assign = txid("assign", slug, vout)
            log.record_move(
                "assignment", assign, mint_outpoint=ticket, spent=spent, vout=0,
                holder_pubkey=key(holder), at=DOORS,
            )  # fmt: skip
            spent = f"{assign}:0"
            for hop in range(rng.choice([0, 0, 1, 2, 3])):
                holder = rng.randrange(40)
                move = txid("transfer", slug, vout, hop)
                log.record_move(
                    "transfer", move, mint_outpoint=ticket, spent=spent, vout=0,
                    holder_pubkey=key(holder), at=DOORS, price="100.00",
                )  # fmt: skip
                spent = f"{move}:0"
            roll = rng.random()
            if roll < 0.35:
                gate.record(ticket, gate_id="north-1", at=DOORS + timedelta(minutes=vout))
            elif roll < 0.5:  # the holder swept it after the lock height: it left the system
                event = type("E", (), {})()
                event.kind, event.outpoint, event.spending_txid = "confirmed", spent, txid(vout)
                event.block_height, event.block_hash = 1100, "ee" * 32
                sync.apply(event)
                continue
            plan["holders"].setdefault(key(holder), []).append(ticket)
    return plan


def reference(store: TicketStore) -> set[tuple]:
    return {
        (r["ticket"], r["outpoint"], r["holder"], int(r["transfers"]), r["checkin"])
        for r in store.select(ONE_QUERY)
    }


def answers(records) -> set[tuple]:
    return {
        (
            r.iri,
            str(r.outpoint),
            r.holder_pubkey,
            r.transfer_count,
            r.checked_in_at.isoformat().replace("+00:00", "Z") if r.checked_in_at else None,
        )
        for r in records
    }


@pytest.fixture(scope="module")
def small():
    store = TicketStore()
    plan = fill(store, {"spring-fest-2027": 40, "winter-2027": 15})
    return store, plan


def test_the_narrow_queries_answer_like_the_old_one(small):
    store, plan = small
    tickets = TicketRepository(store)
    expected = reference(store)
    assert answers(tickets.all()) == expected
    for slug in plan["mints"]:
        event = str(event_iri(slug))
        assert answers(tickets.for_event(slug)) == {
            row for row in expected if row[0] in {t.iri for t in tickets.all() if t.event == event}
        }
    for holder, held in plan["holders"].items():
        assert sorted(str(t.mint_outpoint) for t in tickets.held_by(holder)) == sorted(held)
    for row in expected:
        mint = Outpoint.parse(row[0].rsplit("/", 1)[-1].replace("-", ":"))
        assert answers([tickets.get(mint)]) == {row}


def test_a_ticket_that_left_the_system_is_not_listed(small):
    store, plan = small
    tickets = TicketRepository(store)
    listed = {t.iri for t in tickets.all()}
    swept = [
        o for o in TicketOutputRepository(store).all()
        if o.spent_by and UtxoSync(store)._external(o.spent_by)
    ]  # fmt: skip
    assert swept, "the fixture should sweep some tickets"
    for output in swept:
        assert tickets.get(output.ticket) is None
        assert str(output.ticket) not in {str(t.mint_outpoint) for t in tickets.all()}
    assert len(listed) == len(reference(store))


def test_unknown_or_empty_lookups(small):
    store, _ = small
    tickets = TicketRepository(store)
    assert tickets.get(Outpoint("ab" * 32, 0)) is None
    assert tickets.for_event("no-such-event") == []
    assert tickets.held_by("03" + "99" * 32) == []
    assert TicketRepository(TicketStore()).all() == []


# --- Timings on a full event ---------------------------------------------------------------


@pytest.fixture(scope="module")
def full():
    store = TicketStore()
    plan = fill(store, {"full-house-2027": 300, "spring-fest-2027": 60}, seed=11)
    return store, plan


def best_of(fn, runs: int = 3) -> float:
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        fn()
        times.append(time.perf_counter() - start)
    return min(times)


def test_queries_on_a_full_event_stay_within_budget(full):
    store, plan = full
    tickets = TicketRepository(store)
    log = ProvenanceLog(store)
    mint = plan["mints"]["full-house-2027"]
    holder = max(plan["holders"], key=lambda h: len(plan["holders"][h]))
    measured = {
        "for_event": best_of(lambda: tickets.for_event("full-house-2027")),
        "all": best_of(tickets.all),
        "held_by": best_of(lambda: tickets.held_by(holder)),
        "get": best_of(lambda: tickets.get(f"{mint}:7")),
        "history": best_of(lambda: log.history(f"{mint}:7")),
    }
    slow = {
        name: round(seconds, 3) for name, seconds in measured.items() if seconds > BUDGET_S[name]
    }
    assert not slow, f"over budget {BUDGET_S}: {slow}"
    assert len(tickets.for_event("full-house-2027")) > 250


def test_history_reads_only_the_ticket_not_the_whole_mint(full):
    store, plan = full
    mint = plan["mints"]["full-house-2027"]
    graph = ProvenanceLog(store)._ticket_graph(ticket_iri(f"{mint}:7"))
    assert 5 < len(graph) < 60  # the mint graph alone has over 1000 triples
    assert len(store.get_graph(f"https://campus-tickets.example/tx/{mint}")) > 1000
