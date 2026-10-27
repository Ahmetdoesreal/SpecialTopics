"""Synthetic events, tickets, transfers and check-ins (MODEL-14).

Deterministic for a seed, shaped like ``contracts/openapi.yaml`` (Event,
Ticket, TransferRequest) and following the project's rules, so it can feed
demos, the reports screen (MODEL-08) and load tests without a chain:

- capacity <= 300, resale_cap <= price, at most 3 transfers per ticket;
- transfers happen before the event starts, each at or below the resale cap,
  never to the current holder;
- only assigned tickets of events that have started are checked in, once,
  around the doors-open time; a used ticket never moves again.

Keys and txids are random hex of the right shape, **not** real secp256k1
points or transactions: never use them on a chain.

CLI: ``python -m campus_tickets_model.synthetic --seed 7 --events 5``
prints the dataset as JSON; ``--report`` prints the MODEL-08 report payload.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import uuid
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

MAX_CAPACITY = 300
MAX_TRANSFERS = 3

_NAMES = [
    "Bahar Şenliği",
    "Caz Gecesi",
    "Akustik Akşam",
    "Mezuniyet Konseri",
    "Rock Festivali",
    "Oda Müziği Günleri",
    "Elektronik Gece",
    "Halk Müziği Akşamı",
    "Koro Konseri",
    "Kış Konseri",
]
_VENUES = ["Kampüs Amfi", "Kültür Merkezi", "Spor Salonu", "Mavi Salon", "Açık Hava Sahnesi"]
_GATES = ["north-1", "north-2", "south-1"]
_TURKISH = str.maketrans("çğıİöşüÇĞÖŞÜ", "cgiiosucgosu")


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _slug(name: str, year: int) -> str:
    base = "".join(c if c.isalnum() else "-" for c in name.translate(_TURKISH).lower())
    return "-".join(part for part in f"{base}-{year}".split("-") if part)


@dataclass
class SyntheticData:
    generated_at: str
    seed: int
    events: list[dict] = field(default_factory=list)
    tickets: list[dict] = field(default_factory=list)
    transfers: list[dict] = field(default_factory=list)
    check_ins: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "generated_at": self.generated_at,
            "seed": self.seed,
            "events": self.events,
            "tickets": self.tickets,
            "transfers": self.transfers,
            "check_ins": self.check_ins,
        }

    def report(self) -> dict:
        """The payload the reports screen renders (apps/reports, MODEL-08)."""
        by_event: dict[str, dict] = {}
        for event in self.events:
            by_event[event["id"]] = {
                "event_id": event["id"],
                "name": event["name"],
                "starts_at": event["starts_at"],
                "capacity": event["capacity"],
                "minted": 0,
                "transferred": 0,
                "used": 0,
            }
        for ticket in self.tickets:
            row = by_event[ticket["event_id"]]
            row["minted"] += 1
            row["transferred"] += ticket["transfer_count"] > 0
            row["used"] += ticket["status"] == "used"
        hours = Counter((c["event_id"], c["at"][:13] + ":00:00Z") for c in self.check_ins)
        return {
            "generated_at": self.generated_at,
            "events": list(by_event.values()),
            "checkins_by_hour": [
                {"event_id": event_id, "hour": hour, "count": count}
                for (event_id, hour), count in sorted(hours.items())
            ],
        }


class _Generator:
    def __init__(self, seed: int, now: datetime) -> None:
        self.rng = random.Random(seed)
        self.now = now

    def hex(self, nbytes: int) -> str:
        return self.rng.randbytes(nbytes).hex()

    def pubkey(self) -> str:
        return self.rng.choice("23").rjust(2, "0") + self.hex(32)

    def uuid(self) -> str:
        return str(uuid.UUID(bytes=self.rng.randbytes(16), version=4))

    def event(self, index: int, used_names: set[str]) -> dict:
        rng = self.rng
        name = rng.choice([n for n in _NAMES if n not in used_names] or _NAMES)
        used_names.add(name)
        # Spread events from ~4 months ago to ~2 months ahead, at 17:00-20:00 local (UTC+3).
        day = self.now.date() + timedelta(days=rng.randint(-120, 60))
        start = datetime(day.year, day.month, day.day, rng.choice([14, 15, 16, 17]), 0, tzinfo=UTC)
        end = start + timedelta(hours=rng.choice([3, 4, 5]))
        price = rng.choice([0, 5000, 10000, 15000, 25000, 40000])
        cap = price if price == 0 else rng.choice([price, price * 4 // 5, price // 2])
        past = end <= self.now
        return {
            "id": f"{_slug(name, start.year)}-{index + 1}",
            "name": f"{name} {start.year}",
            "venue": rng.choice(_VENUES),
            "starts_at": _iso(start),
            "ends_at": _iso(end),
            "capacity": rng.randint(20, MAX_CAPACITY),
            "price": price,
            "currency": "TRY",
            "resale_cap": cap,
            "status": "finished" if past else "minted",
            "max_transfers": MAX_TRANSFERS,
            "mint_txid": self.hex(32),
        }

    def tickets_for(self, event: dict, data: SyntheticData) -> None:
        rng = self.rng
        start = datetime.fromisoformat(event["starts_at"])
        sold_share = rng.uniform(0.55, 1.0)
        show_share = rng.uniform(0.75, 0.97)
        started = start <= self.now
        for vout in range(event["capacity"]):
            ticket_id = f"{event['mint_txid']}:{vout}"
            ticket = {
                "id": ticket_id,
                "event_id": event["id"],
                "outpoint": ticket_id,
                "status": "unassigned",
                "holder_pubkey": None,
                "transfer_count": 0,
                "checked_in_at": None,
            }
            data.tickets.append(ticket)
            if rng.random() > sold_share:
                continue
            ticket["status"] = "assigned"
            ticket["holder_pubkey"] = self.pubkey()
            ticket["outpoint"] = f"{self.hex(32)}:0"
            ticket["lock_height"] = 200_000 + rng.randint(0, 50_000)
            self.transfers_for(ticket, event, start, data)
            if started and rng.random() < show_share:
                at = start - timedelta(minutes=rng.triangular(-150, 75, 20))
                ticket["status"] = "used"
                ticket["checked_in_at"] = _iso(at)
                data.check_ins.append(
                    {
                        "ticket_id": ticket_id,
                        "event_id": event["id"],
                        "gate_id": rng.choice(_GATES),
                        "holder_pubkey": ticket["holder_pubkey"],
                        "at": _iso(at),
                    }
                )

    def transfers_for(self, ticket: dict, event: dict, start: datetime, data: SyntheticData):
        rng = self.rng
        count = rng.choices([0, 1, 2, 3], weights=[80, 14, 4, 2])[0]
        when = start - timedelta(days=rng.randint(10, 30))
        for number in range(1, count + 1):
            when += timedelta(hours=rng.randint(2, 72))
            if when >= start:
                break
            to = self.pubkey()
            data.transfers.append(
                {
                    "id": self.uuid(),
                    "ticket_id": ticket["id"],
                    "from_pubkey": ticket["holder_pubkey"],
                    "to_pubkey": to,
                    "price": rng.randint(0, event["resale_cap"] // 100) * 100,
                    "currency": event["currency"],
                    "status": "completed",
                    "transfer_number": number,
                    "created_at": _iso(when),
                }
            )
            ticket["holder_pubkey"] = to
            ticket["outpoint"] = f"{self.hex(32)}:0"
            ticket["transfer_count"] = number


def generate(seed: int = 7, *, events: int = 5, now: datetime | None = None) -> SyntheticData:
    """A dataset of ``events`` events with tickets, transfers and check-ins."""
    if isinstance(events, bool) or not isinstance(events, int) or not 1 <= events <= 50:
        raise ValueError("events must be an integer between 1 and 50")
    moment = (now or datetime(2027, 5, 21, 9, tzinfo=UTC)).astimezone(UTC)
    gen = _Generator(seed, moment)
    data = SyntheticData(generated_at=_iso(moment), seed=seed)
    names: set[str] = set()
    for index in range(events):
        event = gen.event(index, names)
        data.events.append(event)
        gen.tickets_for(event, data)
    data.events.sort(key=lambda e: e["starts_at"])
    return data


def main(argv: list[str] | None = None, *, out=None) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(
        prog="python -m campus_tickets_model.synthetic",
        description="Synthetic campus ticket data (contract-shaped JSON; not real keys or txs).",
    )
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--events", type=int, default=5)
    parser.add_argument("--now", help="ISO 8601 time the data is generated at")
    parser.add_argument("--report", action="store_true", help="print the MODEL-08 report payload")
    args = parser.parse_args(argv)
    now = datetime.fromisoformat(args.now) if args.now else None
    if now is not None and now.tzinfo is None:
        parser.error("--now needs a timezone, e.g. 2027-05-21T09:00:00Z")
    data = generate(args.seed, events=args.events, now=now)
    json.dump(data.report() if args.report else data.as_dict(), out, ensure_ascii=False, indent=2)
    out.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
