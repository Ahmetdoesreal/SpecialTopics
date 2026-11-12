"""Server-side checks for EventInput bodies.

Field pointers and codes match the organizer panel's mock API
(apps/organizer-panel/src/api/mockApi.js), so the panel handles both the same way.
Checks are strict on JSON types: "300" is not a capacity and true is not a price.
Since API-02 the value rules are checked by pySHACL on the event's JSON-LD.
"""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime
from typing import Any

from campus_tickets_api.events.jsonld import event_to_jsonld, shacl_field_errors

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
MAX_TEXT = 200
# RFC 3339 date-time with an explicit offset; "T" and "Z" are case-sensitive here.
DATE_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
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


def _is_text(value: Any, min_length: int) -> bool:
    return isinstance(value, str) and min_length <= len(value) <= MAX_TEXT


def _is_money(value: Any) -> bool:
    # The sign is a rule (SHACL minInclusive 0); the JSON layer only checks the type.
    return _is_int(value) and abs(value) <= MAX_SAFE_INTEGER


def check_event_json(body: Any) -> list[FieldError]:
    """Structure and type errors of an EventInput body (the first stage, API-02).

    Rules about values (lengths, ranges, ends after start, resale cap <= price,
    currency code) are SHACL's: see ``validate_event_input``.
    """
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

    if "name" in body and not isinstance(body["name"], str):
        add("/name", "invalid", "name must be a string")
    # A venue is the name of a Place node; SHACL has no shape for its length.
    if "venue" in body and not _is_text(body["venue"], 0):
        add("/venue", "invalid", "venue must be at most 200 characters")
    for key in ("starts_at", "ends_at"):
        if key in body and parse_date_time(body[key]) is None:
            add(f"/{key}", "invalid_date_time", f"{key} must be an RFC 3339 date-time")
    if "capacity" in body and not _is_int(body["capacity"]):
        add("/capacity", "out_of_range", "capacity must be an integer between 1 and 300")
    for key in ("price", "resale_cap"):
        if key in body and not _is_money(body[key]):
            add(f"/{key}", "invalid_money", f"{key} must be a non-negative integer in minor units")
    if "currency" in body and not isinstance(body["currency"], str):
        add("/currency", "invalid_currency", "currency must be an ISO 4217 code")
    return errors


def validate_event_input(body: Any) -> list[FieldError]:
    """Field errors for an EventInput body (empty list if valid).

    JSON structure first; the fields that pass are mapped to a MusicEvent
    record and validated with pySHACL against the model's EventShape and
    ResaleRuleShape. Both stages report ``{field, code, message}`` with the
    panel's pointers and codes, at most one error per field.
    """
    errors = check_event_json(body)
    if not isinstance(body, dict):
        return errors
    failed = {error["field"] for error in errors}
    usable = {k: v for k, v in body.items() if k in EVENT_INPUT_KEYS and f"/{k}" not in failed}
    record = event_to_jsonld({**usable, "id": "validation", "status": "draft"})
    return errors + shacl_field_errors(record, skip=failed)


_TURKISH = str.maketrans({"ç": "c", "ğ": "g", "ı": "i", "İ": "i", "ö": "o", "ş": "s", "ü": "u"})
_NON_SLUG = re.compile(r"[^a-z0-9]+")


def slugify(name: str) -> str:
    """URL-safe id from a name (same output as the panel's slugify), max 56 chars."""
    text = unicodedata.normalize("NFKD", name.translate(_TURKISH))
    text = "".join(char for char in text if not unicodedata.combining(char)).lower()
    slug = _NON_SLUG.sub("-", text).strip("-")[:56].rstrip("-")
    return slug or "event"
