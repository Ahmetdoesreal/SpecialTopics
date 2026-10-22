"""DATA-04: ticket outputs and transfers written to the store as PROV-O."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from campus_tickets_data import TicketStore
from campus_tickets_data.provenance import (
    ConflictingTransactionError,
    OutputAlreadySpentError,
    ProvenanceError,
    ProvenanceLog,
    TicketMismatchError,
    UnknownOutputError,
)
from campus_tickets_model.iri import Outpoint, event_iri, tx_iri
from campus_tickets_model.jsonld import load_example
from campus_tickets_model.rdf import SCHEMA
from rdflib import URIRef

pytestmark = pytest.mark.filterwarnings(
    "ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"
)

MINT, ASSIGN, T1, T2, T3, T4 = ("aa" * 32, "bb" * 32, "cc" * 32, "dd" * 32, "ee" * 32, "ff" * 32)
ORG = URIRef("https://campus-tickets.example/org/music-club")
EVENT = event_iri("spring-fest-2027")
ALICE, BOB, CAROL = ("02" + "11" * 32, "03" + "22" * 32, "02" + "33" * 32)
T0 = datetime(2027, 4, 1, 9, 30, tzinfo=UTC)
TICKET = f"{MINT}:0"


@pytest.fixture
def log() -> ProvenanceLog:
    log = ProvenanceLog(TicketStore())
    log.record_mint(MINT, range(300), organizer=ORG, event=EVENT, at=T0, block_height=1000)
    return log


def move(log, kind, txid, spent, holder, **extra):
    return log.record_move(
        kind, txid, mint_outpoint=TICKET, spent=spent, vout=0, holder_pubkey=holder, **extra
    )


def test_mint_records_one_ticket_per_output(log):
    assert log.transactions() == [MINT]
    for vout in (0, 150, 299):
        (entry,) = log.history(f"{MINT}:{vout}")
        assert entry.outpoint == Outpoint(MINT, vout)
        assert entry.kind == "mint"
        assert entry.holder_pubkey is None
        assert entry.at == T0
        assert entry.block_height == 1000
        assert entry.spent is False
    assert log.history(f"{MINT}:300") == []
    assert log.current(f"{MINT}:300") is None


def test_full_life_of_a_ticket(log):
    later = T0 + timedelta(days=1)
    assert move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE, at=later, block_height=1010)
    assert move(log, "transfer", T1, f"{ASSIGN}:0", BOB, price="200.00")
    assert move(log, "transfer", T2, f"{T1}:0", CAROL, price=Decimal("250"))
    history = log.history(TICKET)
    assert [(e.kind, e.txid, e.holder_pubkey, e.spent) for e in history] == [
        ("mint", MINT, None, True),
        ("assignment", ASSIGN, ALICE, True),
        ("transfer", T1, BOB, True),
        ("transfer", T2, CAROL, False),
    ]
    assert history[1].at == later and history[1].block_height == 1010
    assert [e.price for e in history] == [None, None, Decimal("200"), Decimal("250")]
    assert log.current(TICKET).outpoint == Outpoint(T2, 0)
    assert log.transfer_count(TICKET) == 2
    assert log.transfer_count(f"{MINT}:1") == 0
    assert log.transactions() == sorted([MINT, ASSIGN, T1, T2])


def test_transfer_count_reaches_three(log):
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    spent = f"{ASSIGN}:0"
    for txid, holder in ((T1, BOB), (T2, CAROL), (T3, ALICE)):
        move(log, "transfer", txid, spent, holder)
        spent = f"{txid}:0"
    # The data layer records what happened on chain; the 3-transfer rule is API-07's.
    assert log.transfer_count(TICKET) == 3


def test_recording_the_same_transaction_twice_is_a_no_op(log):
    assert move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE) is True
    assert move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE) is False
    assert move(log, "transfer", T1, f"{ASSIGN}:0", BOB, price="200.00") is True
    assert move(log, "transfer", T1, f"{ASSIGN}:0", BOB, price="200") is False  # same value
    assert (
        log.record_mint(MINT, range(300), organizer=ORG, event=EVENT, at=T0, block_height=1000)
        is False
    )


@pytest.mark.parametrize(
    "change",
    [{"holder": CAROL}, {"price": "199.99"}, {"at": T0}, {"vout": 1}],
    ids=["holder", "price", "time", "vout"],
)
def test_conflicting_rewrite_is_refused(log, change):
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    move(log, "transfer", T1, f"{ASSIGN}:0", BOB, price="200.00")
    holder = change.pop("holder", BOB)
    vout = change.pop("vout", 0)
    with pytest.raises(ConflictingTransactionError):
        log.record_move(
            "transfer",
            T1,
            mint_outpoint=TICKET,
            spent=f"{ASSIGN}:0",
            vout=vout,
            holder_pubkey=holder,
            **{"price": "200.00", **change},
        )
    assert log.history(TICKET)[-1].holder_pubkey == BOB


def test_conflicting_mint_is_refused(log):
    with pytest.raises(ConflictingTransactionError):
        log.record_mint(MINT, range(3), organizer=ORG, event=EVENT)


def test_double_spend_is_refused(log):
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    with pytest.raises(OutputAlreadySpentError):
        move(log, "assignment", T1, f"{MINT}:0", BOB)
    move(log, "transfer", T1, f"{ASSIGN}:0", BOB)
    with pytest.raises(OutputAlreadySpentError):
        move(log, "transfer", T2, f"{ASSIGN}:0", CAROL)
    assert log.current(TICKET).holder_pubkey == BOB
    assert not log.has_transaction(T2)


def test_unknown_output_is_refused(log):
    with pytest.raises(UnknownOutputError):
        move(log, "assignment", ASSIGN, f"{T4}:0", ALICE)


def test_output_of_another_ticket_is_refused(log):
    with pytest.raises(TicketMismatchError):
        move(log, "assignment", ASSIGN, f"{MINT}:1", ALICE)


def test_transfer_needs_an_assigned_ticket(log):
    with pytest.raises(ProvenanceError, match="assign it before"):
        move(log, "transfer", T1, f"{MINT}:0", BOB)


def test_assignment_must_spend_the_mint_output(log):
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    with pytest.raises(ProvenanceError, match="mint output"):
        move(log, "assignment", T1, f"{ASSIGN}:0", BOB)


def test_failed_writes_leave_no_trace(log):
    before = len(log.store)
    for bad in (
        lambda: move(log, "transfer", T1, f"{MINT}:0", BOB),
        lambda: move(log, "assignment", T1, f"{T4}:0", BOB),
        lambda: move(log, "assignment", T1, f"{MINT}:0", "04" + "11" * 32),
    ):
        with pytest.raises(ValueError):
            bad()
    assert len(log.store) == before
    assert not log.has_transaction(T1)


def test_transactions_live_beside_records(log):
    store = log.store
    event = load_example("event-spring-fest-2027")
    store.put(event)
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    assert event["id"] in store
    assert str(tx_iri(ASSIGN)) in store
    assert log.transactions() == sorted([MINT, ASSIGN])
    graph = store.get_graph(event["id"])
    assert str(graph.value(URIRef(event["id"]), SCHEMA.name)) == "Spring Fest 2027"


def test_history_survives_reopening(tmp_path):
    path = tmp_path / "store"
    log = ProvenanceLog(TicketStore(path))
    log.record_mint(MINT, range(2), organizer=ORG, event=EVENT, at=T0)
    move(log, "assignment", ASSIGN, f"{MINT}:0", ALICE)
    log.store.flush()
    del log

    reopened = ProvenanceLog(TicketStore(path))
    assert [e.kind for e in reopened.history(TICKET)] == ["mint", "assignment"]
    assert reopened.current(TICKET).holder_pubkey == ALICE
