"""Unusual-history flags for a transfer (API-08).

A transfer that passes the resale rules can still look like touting. Such a
transfer is not broadcast on its own: the signed PSBT is kept and an organizer
approves or rejects it (``POST /transfers/{id}/approve`` / ``reject``).

The flags read the ticket's PROV-O history (DATA-05) and the ticket list:

* ``rapid_resale``: the ticket last moved less than ``RAPID_RESALE_S`` ago;
* ``bounce_back``: the new key held this ticket before (A -> B -> A);
* ``bulk_buyer``: the new key already holds ``BULK_BUYER_TICKETS`` or more
  tickets of the same event.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

RAPID_RESALE_S = 3600
BULK_BUYER_TICKETS = 4
FLAG_CODES = ("rapid_resale", "bounce_back", "bulk_buyer")


@dataclass(frozen=True)
class TransferFlag:
    code: str
    message: str

    def as_dict(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


def transfer_flags(
    ticket: dict[str, Any],
    *,
    to_pubkey: str,
    history: Iterable[Any],
    event_tickets: Iterable[dict[str, Any]],
    now: datetime,
) -> list[TransferFlag]:
    """Flags for moving ``ticket`` to ``to_pubkey`` at ``now`` (aware datetime).

    ``history`` holds the ticket's outputs from mint to current (objects with
    ``kind``, ``holder_pubkey`` and ``at``); ``event_tickets`` all tickets of its event.
    """
    entries = list(history)
    flags: list[TransferFlag] = []
    moves = [e for e in entries if e.kind in ("assignment", "transfer") and e.at is not None]
    if moves:
        last = max(e.at for e in moves)
        age = (now - last).total_seconds()
        if 0 <= age < RAPID_RESALE_S:
            minutes = int(age // 60)
            flags.append(
                TransferFlag(
                    "rapid_resale",
                    f"the ticket last moved {minutes} minutes ago (less than "
                    f"{RAPID_RESALE_S // 60} minutes)",
                )
            )
    earlier = {e.holder_pubkey for e in entries if e.holder_pubkey}
    earlier.discard(ticket.get("holder_pubkey"))
    if to_pubkey in earlier:
        flags.append(TransferFlag("bounce_back", "the new key held this ticket before"))
    held = sum(
        1
        for t in event_tickets
        if t.get("holder_pubkey") == to_pubkey
        and t.get("id") != ticket.get("id")
        and t.get("status") not in ("void",)
    )
    if held >= BULK_BUYER_TICKETS:
        flags.append(
            TransferFlag(
                "bulk_buyer",
                f"the new key already holds {held} tickets of this event",
            )
        )
    return flags
