"""MODEL-15: the load-test dataset: 3 sold-out events of 300 tickets, deterministic."""

from __future__ import annotations

import hashlib
import io
import json
import sys
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "contracts/tests"))

from campus_tickets_model.loadtest import (  # noqa: E402
    DEFAULT_NOW,
    FILES,
    dataset_files,
    generate_load,
    main,
)
from openapi_schemas import errors  # noqa: E402


def at(text: str) -> datetime:
    return datetime.fromisoformat(text)


@pytest.fixture(scope="module")
def load():
    return generate_load()


def test_three_sold_out_events_of_300(load):
    data, _ = load
    assert len(data.events) == 3
    per_event = Counter(t["event_id"] for t in data.tickets)
    assert sorted(per_event.values()) == [300, 300, 300]
    assert all(e["capacity"] == 300 for e in data.events)
    assert all(t["status"] in ("assigned", "used") and t["holder_pubkey"] for t in data.tickets)
    for event in data.events:
        vouts = sorted(
            int(t["id"].split(":")[1]) for t in data.tickets if t["event_id"] == event["id"]
        )
        assert vouts == list(range(300))
        assert {t["id"].split(":")[0] for t in data.tickets if t["event_id"] == event["id"]} == {
            event["mint_txid"]
        }


def test_the_events_sit_at_the_three_phases(load):
    data, _ = load
    finished, live, upcoming = data.events
    assert at(finished["ends_at"]) < DEFAULT_NOW
    assert at(live["starts_at"]) == DEFAULT_NOW - timedelta(minutes=25) < at(live["ends_at"])
    assert at(upcoming["starts_at"]) > DEFAULT_NOW
    used = Counter(t["event_id"] for t in data.tickets if t["status"] == "used")
    assert used[finished["id"]] > 250
    assert 0 < used[live["id"]] < 300
    assert used[upcoming["id"]] == 0


def test_records_match_the_contract(load):
    data, _ = load
    for event in data.events:
        assert errors("#/components/schemas/Event", event) == []
    for ticket in data.tickets[::11]:
        assert errors("#/components/schemas/Ticket", ticket) == [], ticket["id"]
    for transfer in data.transfers[::5]:
        assert errors("#/components/schemas/TransferRequest", transfer) == []


def test_nothing_happens_after_now_or_breaks_the_rules(load):
    data, _ = load
    events = {e["id"]: e for e in data.events}
    tickets = {t["id"]: t for t in data.tickets}
    for transfer in data.transfers:
        event = events[tickets[transfer["ticket_id"]]["event_id"]]
        assert at(transfer["created_at"]) < min(at(event["starts_at"]), DEFAULT_NOW)
        assert transfer["price"] <= event["resale_cap"]
    assert max(t["transfer_count"] for t in data.tickets) <= 3
    for check_in in data.check_ins:
        assert at(events[check_in["event_id"]]["starts_at"]) <= at(check_in["at"]) <= DEFAULT_NOW
        assert tickets[check_in["ticket_id"]]["checked_in_at"] == check_in["at"]
    assert len({c["ticket_id"] for c in data.check_ins}) == len(data.check_ins)


def test_gate_plan_is_the_rest_of_the_live_event(load):
    data, plan = load
    live = data.events[1]
    tickets = {t["id"]: t for t in data.tickets}
    assert plan["event_id"] == live["id"]
    offsets = [s["at_offset_ms"] for s in plan["scans"]]
    assert offsets == sorted(offsets) and offsets[0] >= 0
    fresh = [s for s in plan["scans"] if s["expect"] == "accepted"]
    repeats = [s for s in plan["scans"] if s["expect"] == "already_used"]
    assert fresh and repeats
    for scan in fresh:
        ticket = tickets[scan["ticket_id"]]
        assert ticket["event_id"] == live["id"] and ticket["status"] == "assigned"
        assert scan["holder_pubkey"] == ticket["holder_pubkey"]
    assert len({s["ticket_id"] for s in fresh}) == len(fresh)
    for scan in repeats:
        assert tickets[scan["ticket_id"]]["status"] == "used"
    assert {s["gate_id"] for s in plan["scans"]} <= set(plan["gates"])
    # Most arrivals come early: the busiest 5 minutes carry well above the average.
    buckets = Counter(s["at_offset_ms"] // 300_000 for s in fresh)
    assert max(buckets.values()) > len(fresh) / len(buckets)


def test_same_seed_same_bytes_other_seed_other_bytes():
    first = dataset_files(*generate_load(15))
    assert first == dataset_files(*generate_load(15))
    assert first["tickets.json"] != dataset_files(*generate_load(16))["tickets.json"]
    manifest = json.loads(first["manifest.json"])
    for name in FILES:
        assert manifest["sha256"][name] == hashlib.sha256(first[name]).hexdigest()
    assert manifest["counts"]["tickets"] == 900


def test_report_payload_adds_up(load):
    data, _ = load
    report = data.report()
    assert sum(e["minted"] for e in report["events"]) == 900
    assert sum(e["used"] for e in report["events"]) == len(data.check_ins)
    assert sum(r["count"] for r in report["checkins_by_hour"]) == len(data.check_ins)


@pytest.mark.parametrize(
    "kwargs", [{"doors_open_min": -1}, {"doors_open_min": 241}, {"repeat_share": 2}]
)
def test_arguments_are_checked(kwargs):
    with pytest.raises(ValueError):
        generate_load(**kwargs)


def test_cli_writes_the_files(tmp_path):
    out = io.StringIO()
    assert main(["--out", str(tmp_path), "--now", "2027-05-21T17:30:00Z"], out=out) == 0
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted([*FILES, "manifest.json"])
    assert "900 bilet" in out.getvalue()
    assert json.loads((tmp_path / "tickets.json").read_text())[0]["event_id"]
    assert (tmp_path / "events.json").read_bytes() == dataset_files(
        *generate_load(now=datetime(2027, 5, 21, 17, 30, tzinfo=UTC))
    )["events.json"]


def test_the_report_fixture_is_the_generators_output():
    fixture = Path(__file__).resolve().parent / "fixtures" / "load_report.json"
    assert fixture.read_bytes() == dataset_files(*generate_load())["report.json"]
