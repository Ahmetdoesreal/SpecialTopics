"""Synthetic report data whose answers are counted by hand (DATA-11).

A *plan* lists, ticket by ticket, what happens to it: assigned or not, how many
times it is transferred, whether and when it is checked in (and whether someone
tries to check it in twice). ``load`` writes the plan into a ``TicketStore`` the
way the API does (ProvenanceLog moves, CheckInLog entries). The expected report
numbers come from plain Python counting over the plan, never from SPARQL, so the
two can be compared.

``plan_event(seed, minted=50, transferred=10, used=40)`` is the DATA-11 dataset:
50 tickets, 10 of them transferred (1 to 3 times each), 40 checked in.
"""

from __future__ import annotations

import random
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from campus_tickets_data import CheckInLog, ProvenanceLog, TicketStore
from campus_tickets_model.iri import event_iri
from rdflib import URIRef

ORG = URIRef("https://campus-tickets.example/org/music-club")
GATES = ("north-1", "south_2")


@dataclass(frozen=True)
class TicketPlan:
    vout: int
    holders: tuple[str, ...]  # assignment first, then one key per transfer; () = unassigned
    prices: tuple[int | None, ...]  # per transfer
    checkin_at: datetime | None = None
    gate: str | None = None
    second_attempt: bool = False  # a second check-in, which the store must refuse

    @property
    def transfers(self) -> int:
        return max(0, len(self.holders) - 1)


@dataclass
class EventPlan:
    slug: str
    mint_txid: str
    tickets: list[TicketPlan] = field(default_factory=list)

    @property
    def iri(self) -> URIRef:
        return event_iri(self.slug)

    # --- Counted by hand ------------------------------------------------------------

    def minted(self) -> int:
        return len(self.tickets)

    def transferred(self) -> int:
        return sum(1 for t in self.tickets if t.transfers > 0)

    def transfers(self) -> int:
        return sum(t.transfers for t in self.tickets)

    def used(self) -> int:
        return sum(1 for t in self.tickets if t.checkin_at is not None)

    def entries_by_hour(self) -> Counter:
        return Counter(
            t.checkin_at.replace(minute=0, second=0, microsecond=0)
            for t in self.tickets
            if t.checkin_at is not None
        )

    def entries_by_gate(self) -> Counter:
        return Counter(t.gate for t in self.tickets if t.checkin_at is not None)

    def holder_of(self, vout: int) -> str | None:
        holders = self.tickets[vout].holders
        return holders[-1] if holders else None


def plan_event(
    seed: int,
    *,
    slug: str = "bahar-senligi-2027",
    minted: int = 50,
    transferred: int = 10,
    used: int = 40,
    unassigned: int = 4,
    doors: datetime = datetime(2027, 5, 14, 17, 30, tzinfo=UTC),
    second_attempts: int = 3,
) -> EventPlan:
    """A random plan with exactly these totals (deterministic for ``seed``)."""
    if transferred + unassigned > minted or used + unassigned > minted:
        raise ValueError("cannot transfer or use an unassigned ticket")
    rng = random.Random(seed)
    key = lambda: ("02" if rng.random() < 0.5 else "03") + rng.randbytes(32).hex()  # noqa: E731
    vouts = list(range(minted))
    rng.shuffle(vouts)
    assigned = set(vouts[: minted - unassigned])
    moved = set(rng.sample(sorted(assigned), transferred))
    checked = rng.sample(sorted(assigned), used)
    retried = set(rng.sample(checked, min(second_attempts, len(checked))))
    checkin = {
        v: doors + timedelta(minutes=rng.randint(0, 200), seconds=rng.randint(0, 59))
        for v in checked
    }
    tickets = []
    for vout in range(minted):
        holders: list[str] = []
        prices: list[int | None] = []
        if vout in assigned:
            holders.append(key())
            for _ in range(rng.randint(1, 3) if vout in moved else 0):
                # A resale may go back to an earlier holder: still one more transfer.
                back = len(holders) > 1 and rng.random() < 0.2
                holders.append(holders[-2] if back else key())
                prices.append(rng.choice([None, 0, 15000, 20000]))
        tickets.append(
            TicketPlan(
                vout=vout,
                holders=tuple(holders),
                prices=tuple(prices),
                checkin_at=checkin.get(vout),
                gate=rng.choice(GATES) if vout in checkin else None,
                second_attempt=vout in retried,
            )
        )
    return EventPlan(slug, f"{rng.getrandbits(256):064x}", tickets)


class _Txids:
    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed ^ 0x5EED)

    def __call__(self) -> str:
        return f"{self.rng.getrandbits(256):064x}"


def load(store: TicketStore, *plans: EventPlan, seed: int = 0) -> dict[str, int]:
    """Write the plans as the API would; returns how many writes of each kind were refused."""
    log = ProvenanceLog(store)
    gates = CheckInLog(store, log)
    txid = _Txids(seed)
    refused = Counter()
    for plan in plans:
        log.record_mint(plan.mint_txid, range(len(plan.tickets)), organizer=ORG, event=plan.iri)
    # Moves of different events interleave, as they would in time.
    for plan in plans:
        for ticket in plan.tickets:
            mint = f"{plan.mint_txid}:{ticket.vout}"
            current = mint
            for index, holder in enumerate(ticket.holders):
                tx = txid()
                kind = "assignment" if index == 0 else "transfer"
                extra = {}
                if kind == "transfer" and ticket.prices[index - 1] is not None:
                    extra["price"] = str(ticket.prices[index - 1])
                log.record_move(
                    kind,
                    tx,
                    mint_outpoint=mint,
                    spent=current,
                    vout=0,
                    holder_pubkey=holder,
                    **extra,
                )
                current = f"{tx}:0"
    for plan in plans:
        for ticket in sorted(
            plan.tickets, key=lambda t: t.checkin_at or datetime.max.replace(tzinfo=UTC)
        ):
            if ticket.checkin_at is None:
                continue
            mint = f"{plan.mint_txid}:{ticket.vout}"
            assert gates.record(mint, gate_id=ticket.gate, at=ticket.checkin_at).accepted
            if ticket.second_attempt:
                again = gates.record(
                    mint, gate_id=GATES[0], at=ticket.checkin_at + timedelta(minutes=5)
                )
                refused["checkin"] += not again.accepted
    return dict(refused)
