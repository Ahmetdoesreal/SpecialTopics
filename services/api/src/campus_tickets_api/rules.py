"""Resale rules for ticket transfers (API-07).

Pure checks over the ticket and its event, so the same rules apply wherever a
transfer is requested. v1 reads the in-memory ticket state (status,
``checked_in_at``, ``transfer_count``); v2 (API-02/API-08) reads the same facts
from the Oxigraph store.

Rules (contracts/bitcoin-params.json ``resale``, MODEL-03 ResaleRuleShape):

* the price must not exceed the event's ``resale_cap``, nor its original price;
* a ticket moves at most ``max_transfers`` (3) times after its first assignment;
* only an assigned ticket that has not been used can move;
* a ticket cannot be "transferred" to the key that already holds it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

MAX_TRANSFERS = 3


@dataclass(frozen=True)
class Violation:
    field: str  # JSON pointer into the request body; "" for the ticket's state
    code: str
    message: str

    def as_error(self) -> dict[str, str]:
        return {"field": self.field, "code": self.code, "message": self.message}


def _state_violation(ticket: dict[str, Any]) -> Violation | None:
    if ticket["status"] == "used" or ticket.get("checked_in_at"):
        return Violation("", "ticket_used", "a used ticket cannot be transferred")
    if ticket["status"] == "void":
        return Violation("", "ticket_void", "a void ticket cannot be transferred")
    if ticket.get("released_txid"):
        return Violation(
            "", "ticket_released", "the holder took the ticket after its lock; it cannot move"
        )
    if ticket["status"] != "assigned" or not ticket.get("holder_pubkey"):
        return Violation("", "ticket_unassigned", "assign the ticket before transferring it")
    return None


def check_transfer(
    ticket: dict[str, Any], event: dict[str, Any], *, to_pubkey: str, price: int
) -> list[Violation]:
    """Every rule the transfer would break (empty list: allowed)."""
    violations = []
    state = _state_violation(ticket)
    if state is not None:
        violations.append(state)
    limit = event.get("max_transfers", MAX_TRANSFERS)
    if ticket.get("transfer_count", 0) >= limit:
        violations.append(
            Violation(
                "", "max_transfers_reached", f"the ticket was already transferred {limit} times"
            )
        )
    if price > event["resale_cap"]:
        violations.append(
            Violation(
                "/price",
                "price_above_resale_cap",
                f"price {price} exceeds the resale cap {event['resale_cap']}",
            )
        )
    elif price > event["price"]:  # resale_cap <= price is enforced, but never trust one check
        violations.append(
            Violation(
                "/price",
                "price_above_original",
                f"price {price} exceeds the original price {event['price']}",
            )
        )
    if to_pubkey == ticket.get("holder_pubkey"):
        violations.append(
            Violation("/to_pubkey", "same_holder", "the ticket already belongs to this key")
        )
    return violations


def next_transfer_number(ticket: dict[str, Any]) -> int:
    return ticket.get("transfer_count", 0) + 1
