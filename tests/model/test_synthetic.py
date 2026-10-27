"""MODEL-14: the synthetic dataset is deterministic, contract-shaped and follows the rules."""

from __future__ import annotations

import io
import json
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "contracts/tests"))

from campus_tickets_model.synthetic import MAX_TRANSFERS, generate, main  # noqa: E402
from openapi_schemas import errors  # noqa: E402

NOW = datetime(2027, 5, 21, 9, tzinfo=UTC)


def at(text: str) -> datetime:
    return datetime.fromisoformat(text)


@pytest.fixture(scope="module")
def data():
    return generate(7, events=6, now=NOW)


def test_same_seed_same_data_other_seed_other_data():
    assert generate(3, events=3).as_dict() == generate(3, events=3).as_dict()
    assert generate(3, events=3).as_dict() != generate(4, events=3).as_dict()


@pytest.mark.parametrize("seed", range(5))
def test_records_match_the_contract(seed):
    data = generate(seed, events=4, now=NOW)
    for event in data.events:
        assert errors("#/components/schemas/Event", event) == [], event["id"]
    for ticket in data.tickets[::7]:  # a sample: the full set is a few hundred
        assert errors("#/components/schemas/Ticket", ticket) == [], ticket["id"]
    for transfer in data.transfers:
        assert errors("#/components/schemas/TransferRequest", transfer) == []


def test_event_rules(data):
    ids = [e["id"] for e in data.events]
    assert len(set(ids)) == len(ids)
    assert [e["starts_at"] for e in data.events] == sorted(e["starts_at"] for e in data.events)
    for event in data.events:
        assert 1 <= event["capacity"] <= 300
        assert event["resale_cap"] <= event["price"]
        assert at(event["starts_at"]) < at(event["ends_at"])
        assert event["status"] == ("finished" if at(event["ends_at"]) <= NOW else "minted")
        tickets = [t for t in data.tickets if t["event_id"] == event["id"]]
        assert len(tickets) == event["capacity"]
        assert {t["id"].split(":")[0] for t in tickets} == {event["mint_txid"]}


def test_transfer_rules(data):
    events = {e["id"]: e for e in data.events}
    tickets = {t["id"]: t for t in data.tickets}
    chains = defaultdict(list)
    for transfer in data.transfers:
        chains[transfer["ticket_id"]].append(transfer)
    assert chains, "the seed should produce some transfers"
    for ticket_id, moves in chains.items():
        ticket = tickets[ticket_id]
        event = events[ticket["event_id"]]
        assert len(moves) == ticket["transfer_count"] <= MAX_TRANSFERS
        assert [m["transfer_number"] for m in moves] == list(range(1, len(moves) + 1))
        for previous, move in zip(moves, moves[1:], strict=False):
            assert move["from_pubkey"] == previous["to_pubkey"]  # a chain of holders
            assert move["created_at"] > previous["created_at"]
        for move in moves:
            assert move["price"] <= event["resale_cap"]
            assert move["from_pubkey"] != move["to_pubkey"]
            assert at(move["created_at"]) < at(event["starts_at"])
        assert moves[-1]["to_pubkey"] == ticket["holder_pubkey"]
    # Unassigned tickets never move.
    assert all(tickets[t]["status"] != "unassigned" for t in chains)


def test_check_in_rules(data):
    events = {e["id"]: e for e in data.events}
    tickets = {t["id"]: t for t in data.tickets}
    seen = Counter(c["ticket_id"] for c in data.check_ins)
    assert seen and max(seen.values()) == 1  # one entry per ticket
    for check_in in data.check_ins:
        ticket = tickets[check_in["ticket_id"]]
        event = events[ticket["event_id"]]
        assert ticket["status"] == "used"
        assert ticket["checked_in_at"] == check_in["at"]
        assert check_in["holder_pubkey"] == ticket["holder_pubkey"]
        start = at(event["starts_at"])
        assert start - timedelta(hours=3) <= at(check_in["at"]) <= at(event["ends_at"])
        assert at(check_in["at"]) <= NOW
    used = {t["id"] for t in data.tickets if t["status"] == "used"}
    assert used == set(seen)
    # Events that have not started have no entries.
    for event in data.events:
        if at(event["starts_at"]) > NOW:
            assert not any(c["event_id"] == event["id"] for c in data.check_ins)


def test_report_payload_adds_up(data):
    report = data.report()
    assert report["generated_at"] == "2027-05-21T09:00:00Z"
    rows = {row["event_id"]: row for row in report["events"]}
    assert set(rows) == {e["id"] for e in data.events}
    for event_id, row in rows.items():
        tickets = [t for t in data.tickets if t["event_id"] == event_id]
        assert row["minted"] == len(tickets)
        assert row["transferred"] == sum(t["transfer_count"] > 0 for t in tickets)
        assert row["used"] == sum(t["status"] == "used" for t in tickets)
        hourly = [h["count"] for h in report["checkins_by_hour"] if h["event_id"] == event_id]
        assert sum(hourly) == row["used"]
    hours = [h["hour"] for h in report["checkins_by_hour"]]
    assert all(h.endswith(":00:00Z") for h in hours)


@pytest.mark.parametrize("events", [0, 51, True, "3"])
def test_event_count_is_checked(events):
    with pytest.raises(ValueError):
        generate(1, events=events)


def test_cli(capsys):
    out = io.StringIO()
    assert main(["--seed", "2", "--events", "2", "--now", "2027-05-21T09:00:00Z"], out=out) == 0
    dataset = json.loads(out.getvalue())
    assert dataset == json.loads(json.dumps(generate(2, events=2, now=NOW).as_dict()))
    out = io.StringIO()
    main(["--seed", "2", "--events", "2", "--report"], out=out)
    assert set(json.loads(out.getvalue())) == {"generated_at", "events", "checkins_by_hour"}
    with pytest.raises(SystemExit):
        main(["--now", "2027-05-21T09:00:00"])  # naive time
    assert "timezone" in capsys.readouterr().err
