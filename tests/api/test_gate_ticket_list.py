"""GET /events/{event_id}/gate-tickets (found missing by the GATE-14 offline e2e run):
the list a gate downloads to check answers offline."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from api_auth import ORGANIZER, gate_headers
from campus_tickets_api.chain import ChainError
from campus_tickets_chain.ticket_script import TicketScript
from gate_offline import DOORS, OfflineWorld
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = Draft202012Validator(
    json.loads((ROOT / "contracts/schemas/gate-ticket-list.schema.json").read_text())
)


@pytest.fixture
def world() -> OfflineWorld:
    return OfflineWorld(tickets=5)


def listed(world: OfflineWorld) -> dict:
    response = world.api.get(
        f"/events/{world.event_id}/gate-tickets", headers=gate_headers("north-1")
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert not list(SCHEMA.iter_errors(body)), list(SCHEMA.iter_errors(body))
    return body


def test_lists_every_sold_ticket_with_its_holder_and_script(world):
    body = listed(world)
    assert body["event_id"] == world.event_id
    assert body["generated_at"] == "2027-05-14T18:00:00Z"
    assert body["block_height"] == world.chain.tip_height()
    assert [t["ticket_id"] for t in body["tickets"]] == world.ids
    for entry, holder in zip(body["tickets"], world.holders, strict=True):
        ticket = world.ticket(world.ids.index(entry["ticket_id"]))
        assert entry["outpoint"] == ticket["outpoint"]
        assert entry["holder_pubkey"] == holder.pubkey
        script = TicketScript.from_hex(
            holder.pubkey, world.chain.club_pubkey, ticket["lock_height"]
        )
        assert entry["witness_script_hex"] == script.witness_script.hex()


def test_leaves_out_tickets_that_cannot_get_in(world):
    # Used at a gate (here through a sync), void after a reissue, and one never sold.
    synced = world.synced("north-1", [(world.response(0), DOORS)])
    assert synced["summary"]["accepted"] == 1
    reissued = world.api.post(f"/tickets/{world.ids[1]}/reissue")
    assert reissued.status_code in (200, 201), reissued.text
    replacement = reissued.json()["replacement"]["id"]

    ids = [t["ticket_id"] for t in listed(world)["tickets"]]
    assert ids == world.ids[2:]
    assert replacement not in ids  # minted unassigned: no holder yet


def test_follows_a_transfer_to_the_new_holder_and_outpoint(world):
    # What a completed transfer leaves in the store (API-08 records it the same way).
    moved = f"{'ab' * 32}:0"
    world.app.state.tickets.update(
        world.ids[2], holder_pubkey=world.holders[3].pubkey, outpoint=moved
    )
    entry = next(t for t in listed(world)["tickets"] if t["ticket_id"] == world.ids[2])
    assert (entry["holder_pubkey"], entry["outpoint"]) == (world.holders[3].pubkey, moved)


def test_still_lists_without_the_chain_tip(world, monkeypatch):
    def down():
        raise ChainError("node is down")

    monkeypatch.setattr(world.chain, "tip_height", down)
    body = listed(world)
    assert "block_height" not in body
    assert len(body["tickets"]) == 5


def test_needs_a_gate_token_and_a_known_event(world):
    url = f"/events/{world.event_id}/gate-tickets"
    assert world.api.get(url, headers={"Authorization": "Bearer nope"}).status_code == 401
    organizer = world.api.get(url, headers=ORGANIZER)
    assert (organizer.status_code, organizer.json()["code"]) == (403, "role_not_allowed")
    # Any gate of the deployment may download it; the list names no gate.
    assert world.api.get(url, headers=gate_headers("south_2")).status_code == 200
    missing = world.api.get("/events/no-such-event/gate-tickets", headers=gate_headers())
    assert (missing.status_code, missing.json()["code"]) == (404, "not_found")


def test_generated_at_is_the_api_clock(world):
    world.clock.now = DOORS + 90
    assert listed(world)["generated_at"] == "2027-05-14T18:01:30Z"
