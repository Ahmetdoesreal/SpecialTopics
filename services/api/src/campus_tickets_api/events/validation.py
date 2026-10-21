"""Server-side checks for EventInput bodies.

Field pointers and codes match the organizer panel's mock API
(apps/organizer-panel/src/api/mockApi.js), so the panel handles both the same way.
Checks are strict on JSON types: "300" is not a capacity and true is not a price.
"""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime
from typing import Any

EVENT_INPUT_KEYS = (
    "name",
    "venue",
    "starts_at",
    "ends_at",
    "capacity",
    "price",
    "currency",
    "resale_cap",
)
REQUIRED = ("name", "starts_at", "ends_at", "capacity", "price", "currency", "resale_cap")
MAX_CAPACITY = 300
MAX_TEXT = 200
# RFC 3339 date-time with an explicit offset; "T" and "Z" are case-sensitive here.
DATE_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
CURRENCY = re.compile(r"^[A-Z]{3}$")
MAX_SAFE_INTEGER = 2**53 - 1

FieldError = dict[str, str]


def parse_date_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not DATE_TIME.match(value):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_money(value: Any) -> bool:
    return _is_int(value) and 0 <= value <= MAX_SAFE_INTEGER


def _is_text(value: Any, min_length: int) -> bool:
    return isinstance(value, str) and min_length <= len(value) <= MAX_TEXT


def validate_event_input(body: Any) -> list[FieldError]:
    """Return field errors for an EventInput body (empty list if valid)."""
    if not isinstance(body, dict):
        return [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]

    errors: list[FieldError] = []

    def add(field: str, code: str, message: str) -> None:
        if not any(error["field"] == field for error in errors):
            errors.append({"field": field, "code": code, "message": message})

    for key in body:
        if key not in EVENT_INPUT_KEYS:
            add(f"/{key}", "unknown_field", "Unknown field")
    for key in REQUIRED:
        if key not in body:
            add(f"/{key}", "required", "Field is required")

    if "name" in body and not _is_text(body["name"], 1):
        add("/name", "invalid", "name must be 1-200 characters")
    if "venue" in body and not _is_text(body["venue"], 0):
        add("/venue", "invalid", "venue must be at most 200 characters")

    times = {}
    for key in ("starts_at", "ends_at"):
        if key in body:
            times[key] = parse_date_time(body[key])
            if times[key] is None:
                add(f"/{key}", "invalid_date_time", f"{key} must be an RFC 3339 date-time")
    if times.get("starts_at") and times.get("ends_at") and times["ends_at"] <= times["starts_at"]:
        add("/ends_at", "ends_before_start", "ends_at must be after starts_at")

    if "capacity" in body and not (
        _is_int(body["capacity"]) and 1 <= body["capacity"] <= MAX_CAPACITY
    ):
        add("/capacity", "out_of_range", "capacity must be an integer between 1 and 300")
    for key in ("price", "resale_cap"):
        if key in body and not _is_money(body[key]):
            add(f"/{key}", "invalid_money", f"{key} must be a non-negative integer in minor units")
    if "currency" in body and not (
        isinstance(body["currency"], str) and CURRENCY.match(body["currency"])
    ):
        add("/currency", "invalid_currency", "currency must be an ISO 4217 code")
    price, cap = body.get("price"), body.get("resale_cap")
    if _is_money(price) and _is_money(cap) and cap > price:
        add("/resale_cap", "resale_cap_exceeds_price", "resale_cap must not exceed price")

    return errors


_TURKISH = str.maketrans({"ç": "c", "ğ": "g", "ı": "i", "İ": "i", "ö": "o", "ş": "s", "ü": "u"})
_NON_SLUG = re.compile(r"[^a-z0-9]+")


def slugify(name: str) -> str:
    """URL-safe id from a name (same output as the panel's slugify), max 56 chars."""
    text = unicodedata.normalize("NFKD", name.translate(_TURKISH))
    text = "".join(char for char in text if not unicodedata.combining(char)).lower()
    slug = _NON_SLUG.sub("-", text).strip("-")[:56].rstrip("-")
    return slug or "event"
