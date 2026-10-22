"""MODEL-06: stable, canonical IRIs."""

from __future__ import annotations

import pytest
from campus_tickets_model.iri import (
    MAX_VOUT,
    Outpoint,
    event_iri,
    key_iri,
    mint_outpoint_of,
    offer_iri,
    output_iri,
    parse_iri,
    ticket_iri,
    tx_iri,
)
from campus_tickets_model.jsonld import example_names, load_example

TXID = "ab" * 32
BASE = "https://campus-tickets.example/"


@pytest.mark.parametrize("name", [n for n in example_names() if n.startswith("ticket-")])
def test_example_ticket_ids_follow_the_mint_outpoint(name):
    record = load_example(name)
    assert str(ticket_iri(record["mintOutpoint"])) == record["id"]


def test_event_and_offer_iris_match_the_example():
    record = load_example("event-spring-fest-2027")
    assert str(event_iri("spring-fest-2027")) == record["id"]
    assert str(offer_iri("spring-fest-2027")) == record["offers"]["id"]


def test_ticket_iri_is_stable_and_canonical():
    expected = f"{BASE}ticket/{TXID}:7"
    for spelling in (f"{TXID}:7", f"{TXID.upper()}:7", f"{TXID}:007", Outpoint(TXID.upper(), 7)):
        assert str(ticket_iri(spelling)) == expected


def test_each_kind_has_its_own_path():
    assert str(output_iri(f"{TXID}:1")) == f"{BASE}output/{TXID}:1"
    assert str(tx_iri(TXID.upper())) == f"{BASE}tx/{TXID}"
    assert str(key_iri("02" + "cd" * 32)) == f"{BASE}key/02{'cd' * 32}"


@pytest.mark.parametrize(
    "text",
    [
        "",
        TXID,
        f"{TXID}:",
        f"{TXID}:-1",
        f"{TXID}:1.0",
        f"{TXID[:-1]}:0",
        f"{TXID}g:0",
        f"{TXID}:1:2",
        f"{TXID}:{MAX_VOUT + 1}",
        f"{TXID}:12345678901",
        None,
        5,
    ],
)
def test_bad_outpoints(text):
    with pytest.raises(ValueError):
        Outpoint.parse(text)


def test_outpoint_bounds_and_order():
    assert Outpoint(TXID, MAX_VOUT).vout == MAX_VOUT
    with pytest.raises(ValueError):
        Outpoint(TXID, True)
    assert sorted([Outpoint(TXID, 2), Outpoint(TXID, 10)])[0].vout == 2
    assert str(Outpoint.parse(f"{TXID}:0")) == f"{TXID}:0"


@pytest.mark.parametrize("bad", ["", "with space", "x" * 65, "é"])
def test_bad_event_ids(bad):
    with pytest.raises(ValueError):
        event_iri(bad)


@pytest.mark.parametrize("bad", ["04" + "aa" * 32, "02" + "AA" * 32, "02" + "aa" * 31])
def test_bad_keys(bad):
    with pytest.raises(ValueError):
        key_iri(bad)


@pytest.mark.parametrize(
    ("iri", "kind", "key"),
    [
        (f"{BASE}ticket/{TXID}:3", "ticket", f"{TXID}:3"),
        (f"{BASE}output/{TXID}:0", "output", f"{TXID}:0"),
        (f"{BASE}tx/{TXID}", "tx", TXID),
        (f"{BASE}event/spring-fest-2027", "event", "spring-fest-2027"),
    ],
)
def test_parse_round_trips(iri, kind, key):
    assert parse_iri(iri) == (kind, key)


@pytest.mark.parametrize(
    "iri",
    [
        f"https://example.org/ticket/{TXID}:3",
        f"{BASE}ticket/{TXID.upper()}:3",
        f"{BASE}ticket/{TXID}:03",
        f"{BASE}place/main",
        f"{BASE}ticket/",
        f"{BASE}event/spring-fest-2027/offer",
    ],
)
def test_parse_rejects_foreign_or_non_canonical(iri):
    with pytest.raises(ValueError):
        parse_iri(iri)


def test_mint_outpoint_of():
    assert mint_outpoint_of(ticket_iri(f"{TXID}:9")) == Outpoint(TXID, 9)
    with pytest.raises(ValueError, match="not a ticket"):
        mint_outpoint_of(output_iri(f"{TXID}:9"))
