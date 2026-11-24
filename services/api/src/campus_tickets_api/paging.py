"""Pagination for the list operations (API-03).

``GET /events``, ``GET /tickets`` and ``GET /transfers`` take two query parameters:

* ``limit``: items per page, 1..``MAX_LIMIT`` (default ``DEFAULT_LIMIT``);
* ``cursor``: opaque, taken from the previous page's ``Link: rel="next"``.

The body keeps its shape (a list, or ``{"items": [...]}`` for transfers), so a
client that reads one page sees what it saw before. Two headers describe the
page: ``X-Total-Count`` (items matching the filters, all pages) and, when more
follow, ``Link: <?...&cursor=...>; rel="next"``. The link is a query-only
relative reference (RFC 3986 section 4.2): it resolves against the URL the client
called, so it stays right behind a proxy that mounts the API under ``/api``.

The cursor is a keyset cursor: the sort key of the page's last item, base64url
JSON. The next page holds the items sorted after that key, so an item created or
deleted between two requests never makes a page repeat or skip an older item.
"""

from __future__ import annotations

import base64
import binascii
import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

from fastapi import Request, Response

from campus_tickets_api.problems import validation_failed

DEFAULT_LIMIT = 100
MAX_LIMIT = 500
MAX_CURSOR_LENGTH = 512
SortKey = tuple[str | int, ...]


@dataclass(frozen=True)
class PageRequest:
    limit: int
    after: SortKey | None


@dataclass(frozen=True)
class Page:
    items: list[Any]
    total: int
    next_cursor: str | None


def encode_cursor(key: SortKey) -> str:
    raw = json.dumps(list(key), separators=(",", ":"), ensure_ascii=False).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> SortKey:
    """The sort key in ``cursor``; ValueError when it is not one of ours."""
    if not cursor or len(cursor) > MAX_CURSOR_LENGTH:
        raise ValueError("cursor length")
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        key = json.loads(raw.decode())
    except (binascii.Error, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("cursor encoding") from exc
    if not (isinstance(key, list) and key and all(_scalar(part) for part in key)):
        raise ValueError("cursor shape")
    return tuple(key)


def _scalar(value: Any) -> bool:
    return isinstance(value, str) or (isinstance(value, int) and not isinstance(value, bool))


def page_request(limit: str | None, cursor: str | None) -> PageRequest:
    """Check ``limit`` and ``cursor`` (raw query strings); 422 naming the field if wrong."""
    errors = []
    size = DEFAULT_LIMIT
    if limit is not None:
        if not (limit.isascii() and limit.isdigit() and 1 <= int(limit) <= MAX_LIMIT):
            errors.append(
                {
                    "field": "limit",
                    "code": "out_of_range",
                    "message": f"limit must be an integer from 1 to {MAX_LIMIT}",
                }
            )
        else:
            size = int(limit)
    after = None
    if cursor is not None:
        try:
            after = decode_cursor(cursor)
        except ValueError:
            errors.append(
                {
                    "field": "cursor",
                    "code": "invalid_cursor",
                    "message": "cursor must be the value from a previous page's next link",
                }
            )
    if errors:
        raise validation_failed(errors)
    return PageRequest(size, after)


def paginate(items: Sequence[Any], key: Callable[[Any], SortKey], request: PageRequest) -> Page:
    """One page of ``items`` in ``key`` order, after ``request.after``."""
    ordered = sorted(items, key=key)
    if request.after is not None:
        after = request.after
        try:
            ordered = [item for item in ordered if key(item) > after]
        except TypeError:  # a cursor from another list (different key shape)
            raise validation_failed(
                [
                    {
                        "field": "cursor",
                        "code": "invalid_cursor",
                        "message": "cursor does not belong to this list",
                    }
                ]
            ) from None
    page = ordered[: request.limit]
    more = len(ordered) > request.limit
    return Page(page, len(items), encode_cursor(key(page[-1])) if more else None)


def describe(http_request: Request, response: Response, page: Page, limit: int) -> None:
    """Set ``X-Total-Count`` and, when more pages follow, ``Link: rel="next"``."""
    response.headers["X-Total-Count"] = str(page.total)
    if page.next_cursor is None:
        return
    params = [(k, v) for k, v in http_request.query_params.multi_items() if k not in PAGE_PARAMS]
    params += [("limit", str(limit)), ("cursor", page.next_cursor)]
    response.headers["Link"] = f'<?{urlencode(params)}>; rel="next"'


PAGE_PARAMS = ("limit", "cursor")

# OpenAPI documentation shared by the list operations (the contract has the same text).
PAGE_HEADERS = {
    "X-Total-Count": {
        "description": "Items matching the filters, on all pages",
        "schema": {"type": "integer", "minimum": 0},
    },
    "Link": {
        "description": 'Next page, when there is one: `<?...&cursor=...>; rel="next"`',
        "schema": {"type": "string"},
    },
}
