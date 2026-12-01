"""API-12: 300 people through three gates, the network down for 40 minutes.

The plan is made in plain Python first (who enters when, at which gate, online
or offline, and which tickets are shown twice), so the expected outcome is
counted by hand:

* 300 tickets, 3 gates, doors open for two hours;
* every entry in the 40-minute outage is verified offline and synced later,
  in batches of 50, the three gates at the same time, one batch sent twice
  (the gate never saw the first answer);
* 30 tickets are shown a second time at another gate while it is offline
  (a copied QR); 10 of those copies come *before* the holder's own online
  entry, so the late sync must replace the online check-in (first entry wins).

Afterwards exactly 300 check-ins exist, each at its earliest entry, the
duplicates are reported with the first entry's gate and time, the event report
counts 300, and the sync stays within its time budget.
"""

from __future__ import annotations

import random
import secrets
import threading
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime

import pytest
from api_auth import CONFIG
from campus_tickets_api import create_app
from campus_tickets_api.auth import TokenRegistry, hash_token
from campus_tickets_api.chain import MockChain
from fastapi.testclient import TestClient
from gate_offline import EVENT, Holder

PEOPLE = 300
GATES = ("north-1", "south_2", "east-3")
TOKENS = {gate: f"load-test-{gate}" for gate in GATES}
ORGANIZER_TOKEN = "test-organizer-token"
OPEN = int(datetime(2027, 5, 14, 17, tzinfo=UTC).timestamp())
OUTAGE = (OPEN + 30 * 60, OPEN + 70 * 60)
CLOSE = OPEN + 120 * 60
COPIES, EARLY_COPIES = 30, 10
BATCH = 50
# The sync of all offline entries (about 130 with the copies) on a CI runner.
SYNC_BUDGET_S = 30.0


@dataclass(frozen=True)
class Entry:
    person: int
    gate: str
    at: int

    @property
    def offline(self) -> bool:
        return OUTAGE[0] <= self.at < OUTAGE[1]


def plan(seed: int = 2027) -> list[Entry]:
    rng = random.Random(seed)
    entries = [
        Entry(person, rng.choice(GATES), rng.randrange(OPEN, CLOSE)) for person in range(PEOPLE)
    ]
    # Copies shown while a gate is offline: some after the holder's entry, some before.
    online = [e for e in entries if not e.offline]
    early = rng.sample([e for e in online if e.at >= OUTAGE[0] + 60], EARLY_COPIES)
    late = rng.sample(
        [e for e in entries if e.at < OUTAGE[1] - 60 and e not in early], COPIES - EARLY_COPIES
    )
    copies = [
        Entry(
            e.person,
            rng.choice([g for g in GATES if g != e.gate]),
            rng.randrange(OUTAGE[0], min(e.at, OUTAGE[1])),
        )
        for e in early
    ] + [
        Entry(
            e.person,
            rng.choice([g for g in GATES if g != e.gate]),
            rng.randrange(max(e.at, OUTAGE[0]) + 1, OUTAGE[1]),
        )
        for e in late
    ]
    return sorted(entries + copies, key=lambda e: e.at)


def iso(seconds: int) -> str:
    return datetime.fromtimestamp(seconds, UTC).isoformat().replace("+00:00", "Z")


class Venue:
    def __init__(self) -> None:
        config = CONFIG + "," + ",".join(f"gate:{g}:{hash_token(t)}" for g, t in TOKENS.items())
        self.now = OPEN - 86400
        self.app = create_app(
            chain=MockChain(), clock=lambda: self.now, tokens=TokenRegistry.parse(config)
        )
        self.api = TestClient(self.app)
        organizer = {"Authorization": f"Bearer {ORGANIZER_TOKEN}"}
        event = self.api.post("/events", json={**EVENT, "capacity": PEOPLE}, headers=organizer)
        assert event.status_code == 201, event.text
        self.event_id = event.json()["id"]
        self.api.post(f"/events/{self.event_id}/mint", headers=organizer)
        tickets = self.app.state.tickets.list(event_id=self.event_id)  # all 300, not a page
        self.ids = sorted((t["id"] for t in tickets), key=lambda i: int(i.rsplit(":", 1)[1]))
        self.holders = [Holder(i) for i in range(PEOPLE)]
        self.outpoints = {}
        for ticket_id, holder in zip(self.ids, self.holders, strict=True):
            done = self.api.post(
                f"/tickets/{ticket_id}/assign",
                json={"holder_pubkey": holder.pubkey},
                headers=organizer,
            )
            assert done.status_code == 200, done.text
            self.outpoints[ticket_id] = done.json()["outpoint"]

    def headers(self, gate):
        return {"Authorization": f"Bearer {TOKENS[gate]}"}

    def sign(self, entry: Entry, challenge: dict) -> dict:
        ticket_id = self.ids[entry.person]
        fields = {
            **{
                k: challenge[k] for k in ("event_id", "gate_id", "nonce", "issued_at", "expires_at")
            },
            "v": 1,
            "type": "gate-response",
            "ticket_id": ticket_id,
            "outpoint": self.outpoints[ticket_id],
            "pubkey": self.holders[entry.person].pubkey,
        }
        return {**fields, "sig": self.holders[entry.person].sign(fields)}

    def online(self, entry: Entry) -> dict:
        self.now = entry.at
        challenge = self.api.post(
            "/gate/challenge",
            json={"event_id": self.event_id, "gate_id": entry.gate},
            headers=self.headers(entry.gate),
        ).json()
        verdict = self.api.post(
            "/gate/verify", json=self.sign(entry, challenge), headers=self.headers(entry.gate)
        )
        assert verdict.status_code == 200, verdict.text
        return verdict.json()

    def offline(self, entry: Entry) -> dict:
        """The gate's own challenge (GATE-08), answered by the wallet."""
        challenge = {
            "event_id": self.event_id,
            "gate_id": entry.gate,
            "nonce": secrets.token_hex(32),
            "issued_at": entry.at - 3,
            "expires_at": entry.at + 57,
        }
        return {"response": self.sign(entry, challenge), "checked_in_at": entry.at}

    def sync(self, gate: str, entries: list[dict]) -> dict:
        response = self.api.post(
            "/gate/sync",
            json={"event_id": self.event_id, "gate_id": gate, "entries": entries},
            headers=self.headers(gate),
        )
        assert response.status_code == 200, response.text
        return response.json()


@pytest.fixture(scope="module")
def night():
    """Run the whole night once; the tests below read what happened."""
    entries = plan()
    venue = Venue()
    queues: dict[str, list[dict]] = defaultdict(list)
    online_results = []
    for entry in entries:  # in time order, as people arrive
        if entry.offline:
            queues[entry.gate].append(venue.offline(entry))
        else:
            online_results.append((entry, venue.online(entry)))
    venue.now = OUTAGE[1] + 5 * 60  # the network is back

    results: dict[str, list[dict]] = defaultdict(list)
    took: dict[str, float] = {}

    def drain(gate):
        start = time.perf_counter()
        queue = queues[gate]
        for offset in range(0, len(queue), BATCH):
            batch = queue[offset : offset + BATCH]
            results[gate].append(venue.sync(gate, batch))
            if gate == GATES[0] and offset == 0:  # the first answer never arrived
                results[gate].append(venue.sync(gate, batch))
        took[gate] = time.perf_counter() - start

    threads = [threading.Thread(target=drain, args=(gate,)) for gate in GATES]
    started = time.perf_counter()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return {
        "venue": venue,
        "entries": entries,
        "queues": queues,
        "online": online_results,
        "results": results,
        "took": took,
        "total_s": time.perf_counter() - started,
    }


def first_entries(entries):
    """By hand: each person's earliest entry."""
    first = {}
    for entry in entries:
        if entry.person not in first or entry.at < first[entry.person].at:
            first[entry.person] = entry
    return first


def test_the_plan_has_what_the_scenario_says(night):
    entries = night["entries"]
    assert len({e.person for e in entries}) == PEOPLE
    assert len(entries) == PEOPLE + COPIES
    offline = [e for e in entries if e.offline]
    assert 100 <= len(offline) <= 200
    counts = Counter(e.person for e in entries)
    assert sum(1 for n in counts.values() if n == 2) == COPIES
    assert {e.gate for e in entries} == set(GATES)


def test_every_person_is_checked_in_once_at_their_first_entry(night):
    venue = night["venue"]
    first = first_entries(night["entries"])
    checkins = venue.app.state.checkins
    assert checkins.count() == PEOPLE
    for person, entry in first.items():
        stored = checkins.get(venue.ids[person])
        assert (stored.gate_id, stored.at) == (entry.gate, datetime.fromtimestamp(entry.at, UTC))
        ticket = venue.api.get(f"/tickets/{venue.ids[person]}").json()
        assert (ticket["status"], ticket["checked_in_at"]) == ("used", iso(entry.at))


def all_results(night):
    return [r for gate in GATES for batch in night["results"][gate] for r in batch["results"]]


def replaced_entries(night):
    """The plan entry each superseded check-in was, and whether it was offline."""
    venue, entries = night["venue"], night["entries"]
    person_of = {ticket_id: person for person, ticket_id in enumerate(venue.ids)}
    found = []
    for result in all_results(night):
        if "superseded" not in result:
            continue
        person = person_of[result["ticket_id"]]
        old = result["superseded"]
        (entry,) = [
            e
            for e in entries
            if e.person == person and (e.gate, iso(e.at)) == (old["gate_id"], old["checked_in_at"])
        ]
        found.append(entry)
    return found


def test_the_sync_reports_each_entry_by_hand_count(night):
    """The gates sync at the same time, so a later entry may be accepted first and then
    replaced by an earlier one from another gate: the counts allow for exactly that."""
    entries, first = night["entries"], first_entries(night["entries"])
    offline = [e for e in entries if e.offline]
    totals = Counter()
    for gate in GATES:
        for batch in night["results"][gate]:
            totals.update(batch["summary"])
    resent = min(BATCH, len(night["queues"][GATES[0]]))
    winners = sum(1 for e in offline if first[e.person] == e)
    replaced_synced = sum(1 for e in replaced_entries(night) if e.offline)
    assert totals["accepted"] - replaced_synced == winners
    assert totals["accepted"] + totals["duplicate"] == len(offline)
    assert totals["already_synced"] == resent  # the batch sent twice
    assert totals["rejected"] == 0


def test_copies_shown_before_the_online_entry_replace_it(night):
    entries, first = night["entries"], first_entries(night["entries"])
    replaced = replaced_entries(night)
    # A replaced check-in is never anyone's first entry.
    assert all(first[e.person] != e for e in replaced)
    # Every online check-in with an earlier offline entry was replaced, and only those.
    online_replaced = sorted((e.person, e.at) for e in replaced if not e.offline)
    expected = sorted(
        (o.person, o.at)
        for o in entries
        if not o.offline and first[o.person].offline and first[o.person] != o
    )
    assert online_replaced == expected
    assert len(expected) >= EARLY_COPIES


def test_duplicates_name_the_first_entry(night):
    venue, first = night["venue"], first_entries(night["entries"])
    by_ticket = {ticket_id: person for person, ticket_id in enumerate(venue.ids)}
    duplicates = [r for r in all_results(night) if r["result"] == "duplicate"]
    assert duplicates
    for result in duplicates:
        entry = first[by_ticket[result["ticket_id"]]]
        assert (result["first_gate_id"], result["first_checkin_at"]) == (entry.gate, iso(entry.at))
    # Online, the second showing was turned away as already used.
    refused = [v for _, v in night["online"] if v["result"] == "rejected"]
    assert all(v["reason"] == "already_used" for v in refused)


def test_the_event_report_counts_300(night):
    venue = night["venue"]
    organizer = {"Authorization": f"Bearer {ORGANIZER_TOKEN}"}
    report = venue.api.get(f"/reports/events/{venue.event_id}", headers=organizer).json()
    assert report["used"] == PEOPLE
    hours = report["checkins_by_hour"]
    assert sum(h["count"] for h in hours) == PEOPLE
    by_gate = Counter()
    for hour in hours:
        by_gate.update(hour["by_gate"])
    assert by_gate == Counter(e.gate for e in first_entries(night["entries"]).values())


def test_the_sync_is_fast_enough(night):
    assert night["total_s"] < SYNC_BUDGET_S, night["took"]
