"""Tell the organizer what became of a mint (CHAIN-06).

``MintMonitor`` follows mint transactions with a ``ConfirmationTracker`` and turns
its events into ``MintNotice``s, each with a Turkish sentence for the organizer
and the data a program needs (txid, ticket count, ticket ids). Notices go to
every sink (any callable); a sink that fails is logged and the others still run.

With ``auto_bump`` a stuck mint is replaced at a higher fee (``rbf.bump_fee``):
the notice ``mint_bumped`` carries ``moved`` (old ticket id -> new) and the
monitor follows the replacement instead. Ticket ids are only safe to record
after ``mint_final``.

Kinds: mint_sent, mint_seen, mint_confirmed, mint_final, mint_stuck, mint_bumped,
mint_bump_failed, mint_replaced, mint_dropped, mint_conflicted, mint_reorged.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

from campus_tickets_chain.confirmations import ConfirmationTracker, Rpc, TxEvent
from campus_tickets_chain.mint import MintResult
from campus_tickets_chain.mint_fees import DEFAULT_CONF_TARGET, MAX_FEE_RATE
from campus_tickets_chain.rbf import RbfError, bump_fee

log = logging.getLogger(__name__)

Sink = Callable[["MintNotice"], None]


@dataclass(frozen=True)
class MintNotice:
    kind: str
    txid: str
    event_id: str | None
    tickets: int
    message: str
    ticket_ids: tuple[str, ...] = ()
    details: dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        details = {k: str(v) if isinstance(v, Decimal) else v for k, v in self.details.items()}
        return {
            "kind": self.kind,
            "txid": self.txid,
            "event_id": self.event_id,
            "tickets": self.tickets,
            "message": self.message,
            "ticket_ids": list(self.ticket_ids),
            "details": details,
        }


@dataclass(frozen=True)
class _Mint:
    event_id: str | None
    vouts: tuple[int, ...]


def _short(txid: str) -> str:
    return f"{txid[:8]}…"


def _rate(value: Decimal | None) -> str:
    return "?" if value is None else f"{value.normalize():f}"


def message_for(kind: str, *, name: str, txid: str, tickets: int, **data: Any) -> str:
    """The organizer's sentence for a notice (Turkish, as the panel)."""
    head = f"{name}: {tickets} biletlik mint ({_short(txid)})"
    rate = _rate(data.get("fee_rate"))
    by = _short(data.get("replaced_by") or "?")
    texts = {
        "mint_sent": f"{head} yayınlandı.",
        "mint_seen": f"{head} mempool'da, {rate} sat/vB ücretle onay bekliyor.",
        "mint_confirmed": f"{head} {data.get('block_height')}. blokta onaylandı.",
        "mint_final": (
            f"{head} kesinleşti ({data.get('confirmations')} onay); "
            "bilet kimlikleri artık değişmez."
        ),
        "mint_stuck": (
            f"{head} {data.get('waited_blocks')} bloktur onay bekliyor ({rate} sat/vB)."
        ),
        "mint_bumped": (
            f"{head} ücreti {data.get('original_fee_sat')} → {data.get('fee_sat')} sat artırıldı; "
            f"yeni işlem {_short(data.get('new_txid', ''))}, bilet kimlikleri yeni işleme taşındı."
        ),
        "mint_bump_failed": f"{head} ücreti artırılamadı: {data.get('reason')}.",
        "mint_replaced": f"{head} başka bir işlemle değiştirildi ({by}).",
        "mint_dropped": f"{head} mempool'dan düştü; yeniden yayınlanmalı ya da vazgeçilmeli.",
        "mint_conflicted": f"{head} geçersiz: aynı paraları harcayan başka bir işlem onaylandı.",
        "mint_reorged": f"{head} bloğu zincirden çıktı; yeniden onay bekleniyor.",
    }
    return texts[kind]


class MintMonitor:
    def __init__(
        self,
        wallet: Rpc,
        *,
        sinks: Iterable[Sink] = (),
        tracker: ConfirmationTracker | None = None,
        auto_bump: bool = False,
        conf_target: int = DEFAULT_CONF_TARGET,
        max_fee_rate: Decimal = MAX_FEE_RATE,
    ) -> None:
        self.wallet = wallet
        self.sinks = list(sinks)
        self.tracker = tracker or ConfirmationTracker(wallet)
        self.auto_bump = auto_bump
        self.conf_target = conf_target
        self.max_fee_rate = max_fee_rate
        self._lock = threading.Lock()
        self._mints: dict[str, _Mint] = {}

    def _emit(self, notice: MintNotice) -> MintNotice:
        for sink in self.sinks:
            try:
                sink(notice)
            except Exception:  # one broken sink must not hide the notice from the others
                log.exception("mint notice sink failed for %s", notice.kind)
        return notice

    def _notice(self, kind: str, txid: str, mint: _Mint, **data: Any) -> MintNotice:
        ids = (
            tuple(f"{txid}:{v}" for v in mint.vouts) if kind in ("mint_sent", "mint_final") else ()
        )
        if kind == "mint_bumped":
            ids = tuple(f"{data['new_txid']}:{v}" for v in mint.vouts)
        message = message_for(
            kind, name=mint.event_id or "mint", txid=txid, tickets=len(mint.vouts), **data
        )
        details = {k: v for k, v in data.items() if v is not None}
        return self._emit(
            MintNotice(kind, txid, mint.event_id, len(mint.vouts), message, ids, details)
        )

    # --- Input -----------------------------------------------------------------------

    def add(self, result: MintResult, *, event_id: str | None = None) -> MintNotice:
        """Follow a broadcast mint; the ``mint_sent`` notice."""
        if not result.broadcast:
            raise ValueError("a dry-run mint was not broadcast and cannot be followed")
        mint = _Mint(event_id, tuple(result.ticket_vouts))
        with self._lock:
            self._mints[result.txid] = mint
        self.tracker.track(result.txid, label=event_id)
        return self._notice("mint_sent", result.txid, mint)

    def add_all(
        self, results: Iterable[MintResult], *, event_id: str | None = None
    ) -> list[MintNotice]:
        """Every transaction of a split mint (``mint_fees.EventMint.results``)."""
        return [self.add(result, event_id=event_id) for result in results]

    def following(self) -> list[str]:
        with self._lock:
            return sorted(self._mints)

    # --- Polling ---------------------------------------------------------------------

    def poll(self) -> list[MintNotice]:
        notices: list[MintNotice] = []
        for event in self.tracker.poll():
            with self._lock:
                mint = self._mints.get(event.txid)
            if mint is None:
                continue
            notices.extend(self._handle(event, mint))
        return notices

    def _handle(self, event: TxEvent, mint: _Mint) -> list[MintNotice]:
        txid = event.txid
        if event.kind in ("final", "replaced", "conflicted"):
            with self._lock:
                self._mints.pop(txid, None)
        data: dict[str, Any] = {
            "seen": {"fee_rate": event.fee_rate},
            "confirmed": {"block_height": event.block_height, "block_hash": event.block_hash},
            "final": {"confirmations": event.confirmations, "block_height": event.block_height},
            "stuck": {"waited_blocks": event.waited_blocks, "fee_rate": event.fee_rate},
            "replaced": {"replaced_by": event.replaced_by},
            "conflicted": {"replaced_by": event.replaced_by},
            "reorged": {"block_height": event.block_height},
            "dropped": {},
        }[event.kind]
        notices = [self._notice(f"mint_{event.kind}", txid, mint, **data)]
        if event.kind == "stuck" and self.auto_bump:
            notices.append(self.bump(txid))
        return notices

    def bump(self, txid: str, *, fee_rate: Decimal | int | None = None) -> MintNotice:
        """Replace a followed mint at a higher fee and follow the replacement."""
        with self._lock:
            mint = self._mints.get(txid)
        if mint is None:
            raise KeyError(f"{txid} is not a mint being followed")
        try:
            bumped = bump_fee(
                self.wallet,
                txid,
                fee_rate=fee_rate,
                conf_target=self.conf_target,
                max_fee_rate=self.max_fee_rate,
            )
        except RbfError as error:
            return self._notice("mint_bump_failed", txid, mint, reason=str(error), code=error.code)
        with self._lock:
            self._mints.pop(txid, None)
            self._mints[bumped.txid] = mint
        self.tracker.untrack(txid)
        self.tracker.track(bumped.txid, label=mint.event_id)
        return self._notice(
            "mint_bumped",
            txid,
            mint,
            new_txid=bumped.txid,
            original_fee_sat=bumped.original_fee_sat,
            fee_sat=bumped.fee_sat,
            fee_rate=bumped.fee_rate,
            moved=bumped.moved,
        )


# --- Sinks ---------------------------------------------------------------------------


class JsonlSink:
    """Append each notice as one JSON line (for the API or an operator to read)."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()

    def __call__(self, notice: MintNotice) -> None:
        line = json.dumps(notice.to_json(), ensure_ascii=False, sort_keys=True)
        with self._lock, self.path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")


def log_sink(notice: MintNotice) -> None:
    level = logging.WARNING if notice.kind in _WARNINGS else logging.INFO
    log.log(level, "%s", notice.message)


_WARNINGS = frozenset(
    {"mint_stuck", "mint_bump_failed", "mint_dropped", "mint_conflicted", "mint_reorged"}
)
