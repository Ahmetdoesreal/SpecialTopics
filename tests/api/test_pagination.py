"""API-03: paging of GET /events, /tickets and /transfers, and its edge cases."""

from __future__ import annotations

import base64
import json

import pytest
from api_auth import ORGANIZER
from campus_tickets_api import create_app
from campus_tickets_api.events.repository import InMemoryEventRepository
from campus_tickets_api.paging import DEFAULT_LIMIT, MAX_LIMIT, decode_cursor, encode_cursor
from campus_tickets_api.tickets.repository import InMemoryTicketRepository
from campus_tickets_api.transfers.repository import InMemoryTransferRepository
from fastapi.testclient import TestClient
from openapi_schemas import errors
from paging_client import all_pages, next_params

PROBLEM = "./schemas/error.schema.json"
HOLDER = "02" + "ab" * 32
OTHER = "03" + "cd" * 32


def txid(n: int) -> str:
    return f"{n:064x}"


@pytest.fixture
def tickets() -> InMemoryTicketRepository:
    repo = InMemoryTicketRepository()
    for n in range(250):
        repo.add(
            ticket_id=f"{txid(n % 7)}:{n}",
            event_id="caz-gecesi" if n % 2 else "bahar-senligi",
            holder_pubkey=HOLDER if n % 5 == 0 else None,
        )
    return repo


@pytest.fixture
def transfers() -> InMemoryTransferRepository:
    counter = iter(range(10_000))
    repo = InMemoryTransferRepository(
        new_id=lambda: f"00000000-0000-4000-8000-{next(counter):012d}"
    )
    for n in range(130):
        created = repo.create(
            ticket_id=f"{txid(n)}:0",
            from_pubkey=HOLDER,
            to_pubkey=OTHER,
            price=1000,
            currency="TRY",
            transfer_number=1,
            created_at=f"2027-05-01T10:{n // 60:02d}:{n % 60:02d}Z",
            psbt="cHNidP8=",
            txid=txid(n),
        )
        if n % 3 == 0:
            repo.set_status(created["id"], "flagged")
    return repo


@pytest.fixture
def api(tickets, transfers) -> TestClient:
    app = create_app(InMemoryEventRepository(), tickets=tickets, transfers=transfers)
    return TestClient(app, headers=ORGANIZER)


def ids(items):
    return [item["id"] for item in items]


# --- Pages -------------------------------------------------------------------


def test_the_first_page_has_the_default_size_a_total_and_a_next_link(api):
    response = api.get("/tickets")
    assert response.status_code == 200
    assert len(response.json()) == DEFAULT_LIMIT
    assert response.headers["x-total-count"] == "250"
    assert next_params(response)["limit"] == str(DEFAULT_LIMIT)


def test_following_next_links_gives_every_item_once_in_order(api, tickets):
    for limit in (1, 7, 100, 249, 250, MAX_LIMIT):
        seen = all_pages(api, "/tickets", limit=limit)
        expected = sorted(tickets.list(), key=lambda t: (t["event_id"], t["id"]))
        assert ids(seen) == ids(expected), limit


def test_the_last_page_has_no_next_link(api):
    response = api.get("/tickets", params={"limit": 250})
    assert len(response.json()) == 250
    assert "link" not in response.headers
    assert response.headers["x-total-count"] == "250"


def test_an_empty_list_is_one_page_with_total_zero(api):
    response = api.get("/tickets", params={"event_id": "yok"})
    assert response.json() == []
    assert response.headers["x-total-count"] == "0"
    assert "link" not in response.headers


def test_the_next_link_keeps_the_filters_and_is_relative_to_the_called_url(api):
    response = api.get("/tickets", params={"event_id": "caz-gecesi", "limit": 10})
    link = response.headers["link"]
    assert link.startswith("<?") and link.endswith('>; rel="next"')
    query = next_params(response)
    assert query["event_id"] == "caz-gecesi"
    assert set(query) == {"event_id", "limit", "cursor"}
    every = all_pages(api, "/tickets", event_id="caz-gecesi", limit=10)
    assert len(every) == 125
    assert {t["event_id"] for t in every} == {"caz-gecesi"}


def test_holder_filter_pages_too(api):
    every = all_pages(api, "/tickets", holder_pubkey=HOLDER, limit=4)
    assert len(every) == 50
    assert {t["holder_pubkey"] for t in every} == {HOLDER}


def test_an_item_added_between_pages_is_neither_repeated_nor_skipped(api, tickets):
    first = api.get("/tickets", params={"limit": 50})
    seen = ids(first.json())
    # One ticket sorts before the cursor, one after it.
    tickets.add(ticket_id=f"{'0' * 64}:9999", event_id="bahar-senligi")
    tickets.add(ticket_id=f"{'f' * 64}:9999", event_id="caz-gecesi")
    rest = all_pages(api, "/tickets", **next_params(first))
    seen += ids(rest)
    assert len(seen) == len(set(seen)) == 251
    assert f"{'f' * 64}:9999" in seen


def test_transfers_page_inside_their_items_object(api, transfers):
    response = api.get("/transfers", params={"limit": 50})
    assert set(response.json()) == {"items"}
    assert response.headers["x-total-count"] == "130"
    every = all_pages(api, "/transfers", key="items", limit=50)
    assert ids(every) == ids(transfers.list())
    flagged = all_pages(api, "/transfers", key="items", status="flagged", limit=8)
    assert len(flagged) == 44
    assert {t["status"] for t in flagged} == {"flagged"}


def test_events_page_by_start_time_whatever_the_utc_offset(event_input):
    repo = InMemoryEventRepository()
    client = TestClient(create_app(repo), headers=ORGANIZER)
    starts = [
        "2027-05-14T18:00:00+03:00",  # 15:00 UTC
        "2027-05-14T14:00:00Z",
        "2027-05-14T16:30:00+02:00",  # 14:30 UTC
        "2027-05-14T15:00:00.500Z",
    ]
    for n, start in enumerate(starts):
        created = client.post(
            "/events",
            json={
                **event_input,
                "name": f"Etkinlik {n}",
                "starts_at": start,
                "ends_at": "2027-05-15T01:00:00Z",
            },
        )
        assert created.status_code == 201, created.text
    every = all_pages(client, "/events", limit=1)
    assert [e["starts_at"] for e in every] == [starts[1], starts[2], starts[0], starts[3]]


# --- Limits ------------------------------------------------------------------


@pytest.mark.parametrize("limit", ["0", "501", "-1", "abc", "1.5", "", " 5", "١٠", "9" * 40])
def test_a_limit_out_of_range_is_a_field_error(api, limit):
    response = api.get("/tickets", params={"limit": limit})
    assert response.status_code == 422
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert body["code"] == "validation_failed"
    assert [(e["field"], e["code"]) for e in body["errors"]] == [("limit", "out_of_range")]


@pytest.mark.parametrize("path", ["/events", "/tickets", "/transfers"])
def test_every_list_checks_its_limit(api, path):
    response = api.get(path, params={"limit": MAX_LIMIT + 1})
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"


@pytest.mark.parametrize(
    "cursor",
    [
        "",
        "!!!",
        "a",
        base64.urlsafe_b64encode(b"not json").decode(),
        base64.urlsafe_b64encode(b"[]").decode(),
        base64.urlsafe_b64encode(b'{"id": 1}').decode(),
        base64.urlsafe_b64encode(b"[true]").decode(),
        base64.urlsafe_b64encode(b"[1.5]").decode(),
        base64.urlsafe_b64encode(b"[null]").decode(),
        "A" * 513,
    ],
)
def test_a_cursor_that_is_not_ours_is_a_field_error(api, cursor):
    response = api.get("/tickets", params={"cursor": cursor})
    assert response.status_code == 422
    body = response.json()
    assert errors(PROBLEM, body) == []
    assert [(e["field"], e["code"]) for e in body["errors"]] == [("cursor", "invalid_cursor")]


def test_a_cursor_from_another_list_is_refused_not_a_500(api):
    cursor = encode_cursor((1, 2))  # numbers where the tickets sort by text
    response = api.get("/tickets", params={"cursor": cursor})
    assert response.status_code == 422
    assert response.json()["errors"][0]["code"] == "invalid_cursor"


def test_limit_and_cursor_errors_are_reported_together(api):
    response = api.get("/tickets", params={"limit": "0", "cursor": "!!!"})
    assert [e["field"] for e in response.json()["errors"]] == ["limit", "cursor"]


@pytest.mark.parametrize("key", [("a",), ("bahar", "x:1"), ("ş€😀", 7), (0, "z")])
def test_cursors_round_trip_and_stay_url_safe(key):
    cursor = encode_cursor(key)
    assert decode_cursor(cursor) == key
    assert set(cursor) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")


def test_a_cursor_for_an_item_past_the_end_gives_an_empty_page(api):
    cursor = encode_cursor(("zzz", "zzz"))
    response = api.get("/tickets", params={"cursor": cursor})
    assert response.status_code == 200
    assert response.json() == []
    assert response.headers["x-total-count"] == "250"
    assert "link" not in response.headers


def test_paging_parameters_are_in_the_contract():
    from openapi_schemas import openapi

    spec = openapi()
    for path in ("/events", "/tickets", "/transfers"):
        refs = [p.get("$ref") for p in spec["paths"][path]["get"]["parameters"]]
        assert "#/components/parameters/Limit" in refs, path
        assert "#/components/parameters/Cursor" in refs, path
        headers = spec["paths"][path]["get"]["responses"]["200"]["headers"]
        assert set(headers) == {"X-Total-Count", "Link"}, path
    limit = spec["components"]["parameters"]["Limit"]["schema"]
    assert (limit["minimum"], limit["maximum"], limit["default"]) == (1, MAX_LIMIT, DEFAULT_LIMIT)
    assert json.dumps(spec["components"]["parameters"]["Cursor"]["schema"])
