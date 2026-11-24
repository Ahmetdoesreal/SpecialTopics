"""Read every page of a list operation (API-03), as the panel and wallet do."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import parse_qsl

NEXT = re.compile(r'<\?([^>]*)>;\s*rel="next"')


def next_params(response) -> dict[str, str] | None:
    """The query of the response's ``Link: rel="next"``, or None on the last page."""
    found = NEXT.search(response.headers.get("link", ""))
    return dict(parse_qsl(found.group(1))) if found else None


def all_pages(client, path: str, *, key: str | None = None, **params: Any) -> list[Any]:
    """Every item of ``path``; ``key`` names the list in an object body (transfers: items)."""
    items: list[Any] = []
    query: dict[str, Any] | None = params
    while query is not None:
        response = client.get(path, params=query)
        assert response.status_code == 200, response.text
        body = response.json()
        items.extend(body[key] if key else body)
        query = next_params(response)
    return items
