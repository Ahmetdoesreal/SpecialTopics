"""API-12: POST /gate/sync, offline check-ins sent late, the first entry wins."""

from __future__ import annotations

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api.chain import MockChain
from campus_tickets_api.gate.sync import MAX_CLOCK_AHEAD_S, MAX_SYNC_ENTRIES
from gate_offline import DOORS, GATES, Holder, OfflineWorld
from openapi_schemas import errors
from test_contract_conformance import app_operations, contract_operations

RESULT = "./schemas/gate-sync.schema.json#/$defs/GateSyncResult"
REQUEST = "./schemas/gate-sync.schema.json"
PROBLEM = "./schemas/error.schema.json"
NORTH, SOUTH = GATES


def iso(seconds: int) -> str:
    from datetime import UTC, datetime

    return datetime.fromtimestamp(seconds, UTC).isoformat().replace("+00:00", "Z")


@pytest.fixture
def world() -> OfflineWorld:
    return OfflineWorld()


def only(result: dict) -> dict:
    assert errors(RESULT, result) == []
    (entry,) = result["results"]
    return entry


# --- contract ---------------------------------------------------------------------------------


def test_the_operation_is_in_the_contract():
    ops = contract_operations(("/gate/sync",))
    assert ops == {("POST", "/gate/sync"): "syncGateCheckins"}
    assert ops.items() <= app_operations().items()


def test_a_request_body_matches_its_schema(world):
    body = {
        "event_id": world.event_id,
        "gate_id": NORTH,
        "entries": [{"response": world.response(0), "checked_in_at": DOORS}],
    }
    assert errors(REQUEST, body) == []


# --- the plain path ------------------------------------------------------------------------


def test_an_offline_entry_becomes_the_check_in_at_the_gates_time(world):
    at = DOORS - 120  # the gate let them in two minutes before it got the API back
    entry = only(world.synced(NORTH, [(world.response(0, at=at), at)]))
    assert entry == {
        "index": 0,
        "ticket_id": world.ids[0],
        "result": "accepted",
        "first_checkin_at": iso(at),
        "first_gate_id": NORTH,
    }
    ticket = world.ticket(0)
    assert (ticket["status"], ticket["checked_in_at"]) == ("used", iso(at))
    stored = world.app.state.checkins.get(world.ids[0])
    assert (stored.gate_id, stored.holder_pubkey) == (NORTH, world.holders[0].pubkey)


def test_results_keep_the_request_order_and_count_up(world):
    entries = [(world.response(i, at=DOORS - 60 * i), DOORS - 60 * i) for i in (2, 0, 3, 1)]
    result = world.synced(NORTH, entries)
    assert [r["index"] for r in result["results"]] == [0, 1, 2, 3]
    assert [r["ticket_id"] for r in result["results"]] == [world.ids[i] for i in (2, 0, 3, 1)]
    assert result["summary"] == {"accepted": 4, "duplicate": 0, "already_synced": 0, "rejected": 0}
    assert errors(RESULT, result) == []


# --- first entry wins ------------------------------------------------------------------------


def test_the_earliest_entry_wins_whichever_gate_syncs_first(world):
    late, early = DOORS - 60, DOORS - 600
    north = only(world.synced(NORTH, [(world.response(0, gate=NORTH, at=late), late)]))
    assert north["result"] == "accepted"
    south = only(world.synced(SOUTH, [(world.response(0, gate=SOUTH, at=early), early)]))
    assert south["result"] == "accepted"
    assert south["first_gate_id"] == SOUTH
    assert south["superseded"] == {"gate_id": NORTH, "checked_in_at": iso(late)}
    assert world.ticket(0)["checked_in_at"] == iso(early)
    # A third, later entry is a duplicate pointing at the earliest one.
    later = DOORS - 30
    third = only(world.synced(NORTH, [(world.response(0, gate=NORTH, at=later), later)]))
    assert third["result"] == "duplicate"
    assert (third["first_checkin_at"], third["first_gate_id"]) == (iso(early), SOUTH)
    assert world.app.state.checkins.count() == 1


def test_within_one_batch_the_earliest_wins_whatever_the_order(world):
    times = [DOORS - 30, DOORS - 300, DOORS - 90]
    entries = [(world.response(1, at=t), t) for t in times]
    result = world.synced(NORTH, entries)
    assert [r["result"] for r in result["results"]] == ["duplicate", "accepted", "duplicate"]
    assert all(r["first_checkin_at"] == iso(min(times)) for r in result["results"])
    assert all("superseded" not in r for r in result["results"])  # sorted first, no replacing


def test_an_earlier_offline_entry_replaces_a_later_online_check_in(world):
    gate = world.api
    challenge = gate.post(
        "/gate/challenge",
        json={"event_id": world.event_id, "gate_id": NORTH},
        headers=gate_headers(NORTH),
    ).json()
    fields = {
        **{k: challenge[k] for k in ("event_id", "gate_id", "nonce", "issued_at", "expires_at")},
        "v": 1,
        "type": "gate-response",
        "ticket_id": world.ids[2],
        "outpoint": world.ticket(2)["outpoint"],
        "pubkey": world.holders[2].pubkey,
    }
    online = {**fields, "sig": world.holders[2].sign(fields)}
    verdict = gate.post("/gate/verify", json=online, headers=gate_headers(NORTH)).json()
    assert verdict["result"] == "accepted"
    early = DOORS - 900
    entry = only(world.synced(SOUTH, [(world.response(2, gate=SOUTH, at=early), early)]))
    assert entry["result"] == "accepted"
    assert entry["superseded"] == {"gate_id": NORTH, "checked_in_at": iso(DOORS)}
    # The same online response, synced by its gate that thought it was offline: no new entry.
    again = only(world.synced(NORTH, [(online, DOORS)]))
    assert again["result"] == "already_synced"
    assert (again["first_checkin_at"], again["first_gate_id"]) == (iso(early), SOUTH)


# --- sending again ---------------------------------------------------------------------------


def test_sending_a_batch_again_changes_nothing(world):
    entries = [(world.response(i, at=DOORS - 10 * i), DOORS - 10 * i) for i in range(3)]
    first = world.synced(NORTH, entries)
    second = world.synced(NORTH, entries)
    assert first["summary"]["accepted"] == 3
    assert second["summary"] == {"accepted": 0, "duplicate": 0, "already_synced": 3, "rejected": 0}
    for a, b in zip(first["results"], second["results"], strict=True):
        assert (b["first_checkin_at"], b["first_gate_id"]) == (
            a["first_checkin_at"],
            a["first_gate_id"],
        )
    assert world.app.state.checkins.count() == 3


def test_a_nonce_used_for_another_ticket_is_refused(world):
    nonce = "ab" * 32
    world.synced(NORTH, [(world.response(0, nonce=nonce), DOORS)])
    entry = only(world.synced(NORTH, [(world.response(1, nonce=nonce), DOORS)]))
    assert (entry["result"], entry["reason"]) == ("rejected", "nonce_reused")
    assert world.ticket(1)["checked_in_at"] is None


def test_the_same_nonce_at_another_gate_is_its_own_entry(world):
    nonce = "cd" * 32
    world.synced(NORTH, [(world.response(0, gate=NORTH, nonce=nonce), DOORS)])
    entry = only(world.synced(SOUTH, [(world.response(1, gate=SOUTH, nonce=nonce), DOORS)]))
    assert entry["result"] == "accepted"


def test_a_rejected_entry_can_be_fixed_and_sent_again(world):
    good = world.response(0)
    broken = {**good, "sig": "00" * 64}
    assert only(world.synced(NORTH, [(broken, DOORS)]))["reason"] == "bad_signature"
    assert only(world.synced(NORTH, [(good, DOORS)]))["result"] == "accepted"


# --- the holder at that moment -------------------------------------------------------------------


def test_entries_are_checked_against_the_holder_at_their_time(world):
    old = world.ticket(3)
    buyer = Holder(77)
    sold_at = DOORS
    created = world.api.post(
        f"/tickets/{world.ids[3]}/transfers", json={"to_pubkey": buyer.pubkey, "price": 20000}
    ).json()
    signed = MockChain.sign_as_holder(created["psbt"], world.holders[3].pubkey)
    done = world.api.post(f"/transfers/{created['id']}/psbt", json={"psbt": signed})
    assert done.status_code == 200, done.text
    new_outpoint = world.ticket(3)["outpoint"]
    world.clock.now = DOORS + 600

    # The seller after the sale: no longer the holder.
    after = DOORS + 300
    stale = world.response(3, at=after, outpoint=old["outpoint"])
    assert only(world.synced(NORTH, [(stale, after)]))["reason"] == "not_holder"
    # The buyer before the sale: not yet the holder.
    before = sold_at - 300
    early = world.response(3, at=before, holder=buyer, outpoint=new_outpoint)
    assert only(world.synced(NORTH, [(early, before)]))["reason"] == "not_holder"
    # The seller before the sale: they held it then, so the entry counts.
    valid = world.response(3, at=before, outpoint=old["outpoint"])
    entry = only(world.synced(NORTH, [(valid, before)]))
    assert entry["result"] == "accepted"
    stored = world.app.state.checkins.get(world.ids[3])
    assert (stored.holder_pubkey, str(stored.output)) == (world.holders[3].pubkey, old["outpoint"])


# --- rejections ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (lambda r: {**r, "v": 2}, "unsupported_version"),
        (lambda r: {**r, "v": True}, "unsupported_version"),
        (lambda r: {k: v for k, v in r.items() if k != "sig"}, "malformed"),
        (lambda r: {**r, "pubkey": r["pubkey"].upper()}, "malformed"),
        (lambda r: {**r, "extra": 1}, "malformed"),
        (lambda r: {**r, "sig": "00" * 64}, "bad_signature"),
        (lambda r: {**r, "nonce": "ef" * 32}, "bad_signature"),  # signed fields changed
    ],
)
def test_a_bad_response_is_a_rejected_entry_not_a_failed_batch(world, change, reason):
    good = world.response(1)
    result = world.synced(NORTH, [(change(world.response(0)), DOORS), (good, DOORS)])
    assert [r["result"] for r in result["results"]] == ["rejected", "accepted"]
    assert result["results"][0]["reason"] == reason
    assert result["results"][0]["ticket_id"] == world.ids[0]
    assert errors(RESULT, result) == []


def test_an_entry_without_a_ticket_id_is_rejected_with_none(world):
    response = {k: v for k, v in world.response(0).items() if k != "ticket_id"}
    entry = only(world.synced(NORTH, [(response, DOORS)]))
    assert (entry["ticket_id"], entry["reason"]) == (None, "malformed")


def test_wrong_event_and_wrong_gate(world):
    other = world.api.post("/events", json={**_other_event(), "capacity": 1}).json()
    elsewhere = world.response(0, event_id=other["id"])
    assert only(world.synced(NORTH, [(elsewhere, DOORS)]))["reason"] == "wrong_event"
    south = world.response(0, gate=SOUTH)
    assert only(world.synced(NORTH, [(south, DOORS)]))["reason"] == "wrong_gate"


def _other_event():
    return {
        "name": "Başka Etkinlik",
        "starts_at": "2027-06-14T18:00:00Z",
        "ends_at": "2027-06-14T23:00:00Z",
        "price": 1000,
        "currency": "TRY",
        "resale_cap": 1000,
    }


@pytest.mark.parametrize(
    ("issued_shift", "lifetime", "at_shift"),
    [
        (0, 60, -10),  # before the challenge was made
        (0, 60, 61),  # after it expired
        (0, 121, 30),  # a challenge longer than 120 s
    ],
)
def test_an_entry_outside_its_challenge_is_expired(world, issued_shift, lifetime, at_shift):
    response = world.response(0, at=DOORS + issued_shift + 5, lifetime=lifetime)
    at = response["issued_at"] + at_shift
    assert only(world.synced(NORTH, [(response, at)]))["reason"] == "challenge_expired"


def test_an_entry_from_the_future_is_refused(world):
    at = DOORS + MAX_CLOCK_AHEAD_S + 1
    entry = only(world.synced(NORTH, [(world.response(0, at=at), at)]))
    assert entry["reason"] == "future_entry"
    ok = DOORS + MAX_CLOCK_AHEAD_S  # a gate clock a little ahead is fine
    assert only(world.synced(NORTH, [(world.response(1, at=ok), ok)]))["result"] == "accepted"


def test_not_holder_and_void(world):
    stranger = world.response(0, holder=Holder(99))
    assert only(world.synced(NORTH, [(stranger, DOORS)]))["reason"] == "not_holder"
    world.app.state.tickets.update(world.ids[1], status="void")
    assert only(world.synced(NORTH, [(world.response(1), DOORS)]))["reason"] == "ticket_void"


# --- request errors -------------------------------------------------------------------------------


def test_only_the_gate_itself_may_sync(world):
    entries = [(world.response(0), DOORS)]
    assert world.sync(NORTH, entries, headers={"Authorization": "Bearer nope"}).status_code == 401
    organizer = world.sync(NORTH, entries, headers=ORGANIZER)
    assert (organizer.status_code, organizer.json()["code"]) == (403, "role_not_allowed")
    other_gate = world.sync(NORTH, entries, headers=gate_headers(SOUTH))
    assert (other_gate.status_code, other_gate.json()["code"]) == (403, "gate_mismatch")
    assert world.ticket(0)["checked_in_at"] is None


def test_an_unknown_event_is_404(world):
    body = {"event_id": "yok", "gate_id": NORTH, "entries": [{"response": {}, "checked_in_at": 1}]}
    response = world.api.post("/gate/sync", json=body, headers=gate_headers(NORTH))
    assert response.status_code == 404
    assert errors(PROBLEM, response.json()) == []


@pytest.mark.parametrize(
    ("body", "field", "code"),
    [
        ([], "", "invalid_body"),
        (
            {"gate_id": NORTH, "entries": [{"response": {}, "checked_in_at": 1}]},
            "/event_id",
            "required",
        ),
        ({"event_id": "a b", "gate_id": NORTH, "entries": []}, "/event_id", "invalid"),
        ({"event_id": "e", "gate_id": NORTH}, "/entries", "required"),
        ({"event_id": "e", "gate_id": NORTH, "entries": []}, "/entries", "invalid"),
        ({"event_id": "e", "gate_id": NORTH, "entries": {}}, "/entries", "invalid"),
        ({"event_id": "e", "gate_id": NORTH, "entries": [1]}, "/entries/0", "invalid"),
        (
            {"event_id": "e", "gate_id": NORTH, "entries": [{"response": [], "checked_in_at": 1}]},
            "/entries/0/response",
            "invalid",
        ),
        (
            {
                "event_id": "e",
                "gate_id": NORTH,
                "entries": [{"response": {}, "checked_in_at": True}],
            },
            "/entries/0/checked_in_at",
            "invalid",
        ),
        (
            {"event_id": "e", "gate_id": NORTH, "entries": [{"response": {}, "checked_in_at": -1}]},
            "/entries/0/checked_in_at",
            "invalid",
        ),
        (
            {"event_id": "e", "gate_id": NORTH, "entries": [{"response": {}, "at": 1}]},
            "/entries/0/at",
            "unknown_field",
        ),
        ({"event_id": "e", "gate_id": NORTH, "entries": [], "x": 1}, "/x", "unknown_field"),
    ],
)
def test_a_malformed_batch_is_422(world, body, field, code):
    response = world.api.post("/gate/sync", json=body, headers=gate_headers(NORTH))
    assert response.status_code == 422, response.text
    problem = response.json()
    assert errors(PROBLEM, problem) == []
    assert {"field": field, "code": code} in [
        {"field": e["field"], "code": e["code"]} for e in problem["errors"]
    ]


def test_at_most_500_entries_per_request(world):
    entry = {"response": {}, "checked_in_at": DOORS}
    body = {
        "event_id": world.event_id,
        "gate_id": NORTH,
        "entries": [entry] * (MAX_SYNC_ENTRIES + 1),
    }
    response = world.api.post("/gate/sync", json=body, headers=gate_headers(NORTH))
    assert response.status_code in (413, 422)
    if response.status_code == 422:
        assert response.json()["errors"][0]["code"] == "too_many"
    body["entries"] = [entry] * MAX_SYNC_ENTRIES
    ok = world.api.post("/gate/sync", json=body, headers=gate_headers(NORTH))
    assert ok.status_code == 200, ok.text
    assert ok.json()["summary"]["rejected"] == MAX_SYNC_ENTRIES
