"""Load-test datasets: three full events of 300 tickets each (MODEL-15).

Built on the MODEL-14 generator (same record shapes, same rules), but sized and
timed for load tests rather than demos. Every event is minted to the 300-output
limit (CHAIN-05) and sold out, and the three events sit at the three moments a
load test cares about:

- ``finished``: ended two weeks ago; most tickets used. Report and history
  queries over a full event (DATA-09/10, API-14).
- ``live``: doors opened ``doors_open_min`` minutes ago. The tickets already
  checked in are in ``check_ins``; ``gate_plan`` lists the scans still to come,
  spread over the gates, plus repeat scans that must be refused (``already_used``).
  For the gate path (API-11, GATE-08 offline list of 300 tickets).
- ``upcoming``: in ten days; transfers are still happening (API-07/08).

Keys and txids have the right shape but are random (not real secp256k1 points
or transactions): never use them on a chain. Same seed, same files.

CLI: ``python -m campus_tickets_model.loadtest --out build/load`` writes
``events.json``, ``tickets.json``, ``transfers.json``, ``check_ins.json``,
``report.json`` (MODEL-08 payload), ``gate_plan.json`` and ``manifest.json``
(counts and SHA-256 of each file).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from campus_tickets_model.synthetic import (
    _GATES,
    MAX_CAPACITY,
    SyntheticData,
    _Generator,
    _iso,
    _slug,
)

LOAD_EVENTS = 3
DEFAULT_SEED = 15
DEFAULT_NOW = datetime(2027, 5, 21, 17, 30, tzinfo=UTC)
PHASES = ("finished", "live", "upcoming")
FILES = (
    "events.json",
    "tickets.json",
    "transfers.json",
    "check_ins.json",
    "report.json",
    "gate_plan.json",
)

_PLAN = {
    "finished": {"name": "Bahar Şenliği", "start": timedelta(days=-14), "price": 25000},
    "live": {"name": "Mezuniyet Konseri", "start": None, "price": 15000},
    "upcoming": {"name": "Caz Gecesi", "start": timedelta(days=10), "price": 10000},
}


class _LoadGenerator(_Generator):
    def full_event(self, phase: str, index: int, doors_open_min: int) -> dict:
        plan = _PLAN[phase]
        if plan["start"] is None:
            start = self.now - timedelta(minutes=doors_open_min)
        else:
            day = (self.now + plan["start"]).date()
            start = datetime(day.year, day.month, day.day, 16, 0, tzinfo=UTC)
        end = start + timedelta(hours=4)
        price = plan["price"]
        return {
            "id": f"{_slug(plan['name'], start.year)}-load-{index + 1}",
            "name": f"{plan['name']} {start.year} (yük testi)",
            "venue": "Kampüs Amfi",
            "starts_at": _iso(start),
            "ends_at": _iso(end),
            "capacity": MAX_CAPACITY,
            "price": price,
            "currency": "TRY",
            "resale_cap": price * 4 // 5,
            "status": "finished" if end <= self.now else "minted",
            "max_transfers": 3,
            "mint_txid": self.hex(32),
        }

    def sold_out(self, event: dict, phase: str, data: SyntheticData) -> list[dict]:
        """Every output assigned; check-ins up to now. Returns the tickets still to arrive."""
        rng = self.rng
        start = datetime.fromisoformat(event["starts_at"])
        show_share = {"finished": 0.93, "live": 0.9, "upcoming": 0.0}[phase]
        to_come = []
        for vout in range(MAX_CAPACITY):
            ticket_id = f"{event['mint_txid']}:{vout}"
            ticket = {
                "id": ticket_id,
                "event_id": event["id"],
                "outpoint": f"{self.hex(32)}:0",
                "status": "assigned",
                "holder_pubkey": self.pubkey(),
                "transfer_count": 0,
                "checked_in_at": None,
                "lock_height": 210_000 + rng.randint(0, 2_000),
            }
            data.tickets.append(ticket)
            self.transfers_for(ticket, event, start, data)
            if rng.random() >= show_share:
                continue
            # Arrivals: from doors open (start) to 90 minutes later, most in the first half hour.
            at = start + timedelta(seconds=rng.triangular(0, 90 * 60, 15 * 60))
            if at > self.now:
                to_come.append({"ticket": ticket, "at": at})
                continue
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
        return to_come

    def transfers_for(self, ticket: dict, event: dict, start: datetime, data: SyntheticData):
        """As MODEL-14, but never after the dataset's ``now`` (the upcoming event)."""
        rng = self.rng
        count = rng.choices([0, 1, 2, 3], weights=[80, 14, 4, 2])[0]
        when = start - timedelta(days=rng.randint(10, 30))
        for number in range(1, count + 1):
            when += timedelta(hours=rng.randint(2, 72))
            if when >= min(start, self.now):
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

    def gate_plan(self, event: dict, to_come: list[dict], data: SyntheticData, repeats: float):
        """Scans still to happen at the live event, in time order, relative to now."""
        rng = self.rng
        scans = [
            {
                "at_offset_ms": int((item["at"] - self.now).total_seconds() * 1000),
                "gate_id": rng.choice(_GATES),
                "ticket_id": item["ticket"]["id"],
                "holder_pubkey": item["ticket"]["holder_pubkey"],
                "expect": "accepted",
            }
            for item in to_come
        ]
        used = [t for t in data.tickets if t["event_id"] == event["id"] and t["status"] == "used"]
        for ticket in rng.sample(used, k=min(len(used), round(len(scans) * repeats) or 1)):
            scans.append(
                {
                    "at_offset_ms": rng.randint(0, 45 * 60 * 1000),
                    "gate_id": rng.choice(_GATES),
                    "ticket_id": ticket["id"],
                    "holder_pubkey": ticket["holder_pubkey"],
                    "expect": "already_used",
                }
            )
        scans.sort(key=lambda s: (s["at_offset_ms"], s["ticket_id"]))
        return {
            "event_id": event["id"],
            "starts_from": _iso(self.now),
            "gates": list(_GATES),
            "scans": scans,
        }


def generate_load(
    seed: int = DEFAULT_SEED,
    *,
    now: datetime | None = None,
    doors_open_min: int = 25,
    repeat_share: float = 0.05,
) -> tuple[SyntheticData, dict]:
    """(dataset, gate plan): three sold-out events of 300 tickets at the three phases."""
    if not 0 <= doors_open_min <= 240:
        raise ValueError("doors_open_min must be between 0 and 240")
    if not 0 <= repeat_share <= 1:
        raise ValueError("repeat_share must be between 0 and 1")
    moment = (now or DEFAULT_NOW).astimezone(UTC)
    gen = _LoadGenerator(seed, moment)
    data = SyntheticData(generated_at=_iso(moment), seed=seed)
    plan = None
    for index, phase in enumerate(PHASES):
        event = gen.full_event(phase, index, doors_open_min)
        data.events.append(event)
        to_come = gen.sold_out(event, phase, data)
        if phase == "live":
            plan = gen.gate_plan(event, to_come, data, repeat_share)
    return data, plan


def _dump(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def dataset_files(data: SyntheticData, plan: dict) -> dict[str, bytes]:
    """File name -> bytes, including manifest.json with counts and digests."""
    files = {
        "events.json": _dump(data.events),
        "tickets.json": _dump(data.tickets),
        "transfers.json": _dump(data.transfers),
        "check_ins.json": _dump(data.check_ins),
        "report.json": _dump(data.report()),
        "gate_plan.json": _dump(plan),
    }
    manifest = {
        "generated_at": data.generated_at,
        "seed": data.seed,
        "counts": {
            "events": len(data.events),
            "tickets": len(data.tickets),
            "transfers": len(data.transfers),
            "check_ins": len(data.check_ins),
            "gate_scans": len(plan["scans"]),
        },
        "sha256": {name: hashlib.sha256(body).hexdigest() for name, body in files.items()},
    }
    return {**files, "manifest.json": _dump(manifest)}


def write_dataset(directory: Path, data: SyntheticData, plan: dict) -> dict[str, bytes]:
    directory.mkdir(parents=True, exist_ok=True)
    files = dataset_files(data, plan)
    for name, body in files.items():
        (directory / name).write_bytes(body)
    return files


def main(argv: list[str] | None = None, *, out=None) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(
        prog="python -m campus_tickets_model.loadtest",
        description="Load-test dataset: 3 sold-out events of 300 tickets (not real keys or txs).",
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--now", help="ISO 8601 time the data is generated at")
    parser.add_argument("--doors-open", type=int, default=25, help="minutes the live event is on")
    parser.add_argument("--out", required=True, help="directory for the JSON files")
    args = parser.parse_args(argv)
    now = datetime.fromisoformat(args.now) if args.now else None
    if now is not None and now.tzinfo is None:
        parser.error("--now needs a timezone, e.g. 2027-05-21T17:30:00Z")
    data, plan = generate_load(args.seed, now=now, doors_open_min=args.doors_open)
    files = write_dataset(Path(args.out), data, plan)
    counts = json.loads(files["manifest.json"])["counts"]
    print(
        f"{args.out}: {counts['events']} etkinlik, {counts['tickets']} bilet, "
        f"{counts['transfers']} devir, {counts['check_ins']} giriş, "
        f"{counts['gate_scans']} planlı okutma",
        file=out,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
