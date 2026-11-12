"""Contract events <-> schema:MusicEvent JSON-LD, and SHACL errors as field errors (API-02).

The API speaks the contract's ``Event`` (``contracts/openapi.yaml``); the store
keeps ``schema:MusicEvent`` records (``packages/model`` context and shapes):

    Event field     JSON-LD                              note
    id              id = /event/{id}
    name            name
    venue           location (Place) name                 optional
    starts_at       startDate (xsd:dateTime)
    ends_at         endDate (xsd:dateTime)
    capacity        maximumAttendeeCapacity
    price           offers.price (xsd:decimal)           minor units / 100
    currency        offers.priceCurrency
    resale_cap      offers.resaleCap (xsd:decimal)       minor units / 100
    max_transfers   offers.maxTransfers
    status          ct:lifecycleStatus                   draft | minting | minted | finished
    mint_txid       ct:mintTxid                          omitted while null

``shacl_field_errors`` validates the JSON-LD with the model's EventShape and
ResaleRuleShape and turns each violation into ``{field, code, message}`` with
the same pointers and codes the JSON checks use, so the organizer panel shows
SHACL failures next to the right input.
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any

from campus_tickets_model.iri import event_iri, offer_iri
from campus_tickets_model.jsonld import BASE_IRI
from campus_tickets_model.shacl import Violation, validate

CONTEXT_URL = "https://campus-tickets.example/contexts/tickets.jsonld"
ORGANIZER_IRI = f"{BASE_IRI}org/music-club"
ORGANIZER_NAME = "Campus Music Club"
MINOR_UNITS = 2  # kuruş: contract prices are integers in 1/100 of the currency
LIFECYCLE = "ct:lifecycleStatus"
MINT_TXID = "ct:mintTxid"

SCHEMA = "https://schema.org/"
CT = "https://campus-tickets.example/ns#"

FieldError = dict[str, str]


def to_decimal(minor: int) -> str:
    return str(Decimal(minor).scaleb(-MINOR_UNITS).quantize(Decimal(1).scaleb(-MINOR_UNITS)))


def to_minor(value: Any) -> int:
    amount = Decimal(str(value)).scaleb(MINOR_UNITS)
    if amount != amount.to_integral_value():
        raise ValueError(f"{value} has more than {MINOR_UNITS} decimals")
    return int(amount)


def place_iri(event_id: str) -> str:
    return f"{event_iri(event_id)}/place"


def event_to_jsonld(event: dict[str, Any]) -> dict[str, Any]:
    """A contract event (input fields plus id and server fields) as a MusicEvent record.

    Fields that are missing are left out, so a partly invalid input still
    validates the fields it does have (SHACL then reports the missing ones).
    """
    event_id = event["id"]
    doc: dict[str, Any] = {
        "@context": CONTEXT_URL,
        "id": str(event_iri(event_id)),
        "type": "MusicEvent",
        "eventStatus": "EventScheduled",
        "organizer": {"id": ORGANIZER_IRI, "type": "Organization", "name": ORGANIZER_NAME},
    }
    if "name" in event:
        doc["name"] = event["name"]
    if "starts_at" in event:
        doc["startDate"] = event["starts_at"]
    if "ends_at" in event:
        doc["endDate"] = event["ends_at"]
    if "capacity" in event:
        doc["maximumAttendeeCapacity"] = event["capacity"]
    if event.get("venue") is not None:
        doc["location"] = {"id": place_iri(event_id), "type": "Place", "name": event["venue"]}
    offer: dict[str, Any] = {
        "id": str(offer_iri(event_id)),
        "type": "Offer",
        "maxTransfers": event.get("max_transfers", 3),
    }
    if "price" in event:
        offer["price"] = to_decimal(event["price"])
    if "currency" in event:
        offer["priceCurrency"] = event["currency"]
    if "resale_cap" in event:
        offer["resaleCap"] = to_decimal(event["resale_cap"])
    doc["offers"] = offer
    if "status" in event:
        doc[LIFECYCLE] = event["status"]
    if event.get("mint_txid") is not None:
        doc[MINT_TXID] = event["mint_txid"]
    return doc


def _node(value: Any) -> dict[str, Any]:
    if isinstance(value, list):
        value = value[0] if value else {}
    return value if isinstance(value, dict) else {}


def _text(value: Any) -> Any:
    """A compacted literal: plain, or {"@value": ...} when it kept a datatype."""
    return value.get("@value") if isinstance(value, dict) else value


def _date_time(value: Any) -> str:
    """rdflib writes UTC as "+00:00"; the contract's examples (and clients) use "Z"."""
    text = str(_text(value))
    return text[:-6] + "Z" if text.endswith("+00:00") else text


def jsonld_to_event(doc: dict[str, Any]) -> dict[str, Any]:
    """A stored MusicEvent record (EventRepository.get) as a contract Event."""
    event_id = doc["id"].removeprefix(f"{BASE_IRI}event/")
    offer = _node(doc.get("offers"))
    event: dict[str, Any] = {
        "id": event_id,
        "name": _text(doc["name"]),
        "starts_at": _date_time(doc["startDate"]),
        "ends_at": _date_time(doc["endDate"]),
        "capacity": int(_text(doc["maximumAttendeeCapacity"])),
        "price": to_minor(_text(offer["price"])),
        "currency": _text(offer["priceCurrency"]),
        "resale_cap": to_minor(_text(offer["resaleCap"])),
        "status": _text(doc.get(LIFECYCLE, "draft")),
        "max_transfers": int(_text(offer.get("maxTransfers", 3))),
        "mint_txid": _text(doc.get(MINT_TXID)),
    }
    location = _node(doc.get("location"))
    if "name" in location:
        event["venue"] = _text(location["name"])
    return event


# --- SHACL violations -> field errors --------------------------------------------

_FIELDS = {
    f"{SCHEMA}name": "/name",
    f"{SCHEMA}startDate": "/starts_at",
    f"{SCHEMA}endDate": "/ends_at",
    f"{SCHEMA}maximumAttendeeCapacity": "/capacity",
    f"{SCHEMA}price": "/price",
    f"{SCHEMA}priceCurrency": "/currency",
    f"{CT}resaleCap": "/resale_cap",
}
_RANGE = ("MinInclusiveConstraintComponent", "MaxInclusiveConstraintComponent")


def _field_error(violation: Violation) -> FieldError:
    field = _FIELDS.get(violation.path or "", "")
    component = violation.component or ""
    code = "invalid"
    if component == "MinCountConstraintComponent":
        code = "required"
    elif field == "/starts_at" and component == "LessThanConstraintComponent":
        # startDate < endDate fails: the panel marks the end time, as the JSON check does.
        field, code = "/ends_at", "ends_before_start"
    elif field == "/resale_cap" and component == "LessThanOrEqualsConstraintComponent":
        code = "resale_cap_exceeds_price"
    elif field == "/capacity" and component in _RANGE:
        code = "out_of_range"
    elif field in ("/price", "/resale_cap") and component in _RANGE:
        code = "invalid_money"
    elif field == "/currency":
        code = "invalid_currency"
    elif not field:
        code = "invalid_event"  # a server-built part of the record (organizer, offer, ...)
    return {"field": field, "code": code, "message": violation.message or "Invalid value"}


def shacl_field_errors(doc: dict[str, Any], *, skip: set[str] = frozenset()) -> list[FieldError]:
    """Validate a MusicEvent record; one error per field, fields in ``skip`` left out."""
    result = validate(doc)
    errors: list[FieldError] = []
    for violation in result.violations:
        if violation.severity not in (None, "Violation"):
            continue
        error = _field_error(violation)
        if error["field"] in skip or any(e["field"] == error["field"] for e in errors):
            continue
        errors.append(error)
    # A comparison is only meaningful when both sides are valid on their own.
    failed = skip | {e["field"] for e in errors if e["code"] != "resale_cap_exceeds_price"}
    return [
        e
        for e in errors
        if not (e["code"] == "resale_cap_exceeds_price" and "/price" in failed)
        and not (e["code"] == "ends_before_start" and "/starts_at" in failed)
    ]
