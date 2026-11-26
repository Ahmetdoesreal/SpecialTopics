"""Chain changes as numbered events for the store sync, resumable (CHAIN-13).

``ChainEventFeed`` runs a ``SpendWatcher`` (CHAIN-12) and gives every spend it
reports a sequence number. A consumer (the store's ``UtxoSync``, DATA-05)
remembers the last number it applied and asks for the events after it, so
either side can stop and start again without losing or repeating a change:

- **Journal.** Each poll's events are written to an append-only JSON-lines file
  together with the watcher's snapshot, in one ``write`` + ``fsync``. A
  ``state`` line closes the batch: events after the last complete ``state``
  line (a crash in the middle of a write) were never handed out and are dropped
  on open; the restored watcher finds them again.
- **Resume.** A feed opened on an existing journal restores its watcher from
  the last snapshot and continues from the next block; sequence numbers carry
  on. ``read(after_seq)`` serves events from the journal, ``wait`` blocks until
  there are new ones (push instead of the consumer polling the node).
- **What to watch.** The consumer tells the feed which outputs matter
  (``follow``). Outputs that are new since the previous ``follow`` are searched
  for in the blocks scanned meanwhile, so a move's new output that was spent
  before the consumer caught up is still reported.
- **Compaction.** ``compact(keep_after_seq)`` drops events every consumer has
  applied; reading before that point raises ``CursorTooOld``.

Event line: ``{"seq", "kind", "outpoint", "spending_txid", "block_height",
"block_hash"}``; state line: ``{"state": <watcher snapshot>, "seq": last,
"followed_at": height}``.
"""

from __future__ import annotations

import json
import os
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from campus_tickets_chain.psbt import OutPoint
from campus_tickets_chain.watch import Rpc, SpendEvent, SpendWatcher, _outpoint

KINDS = ("mempool", "dropped", "confirmed", "reorged")


class CursorTooOld(LookupError):
    """The events after this cursor were compacted away; resync from the store."""


@dataclass(frozen=True)
class ChainEvent:
    seq: int
    kind: str
    outpoint: OutPoint
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "kind": self.kind,
            "outpoint": str(self.outpoint),
            "spending_txid": self.spending_txid,
            "block_height": self.block_height,
            "block_hash": self.block_hash,
        }

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> ChainEvent:
        if data["kind"] not in KINDS:
            raise ValueError(f"unknown event kind {data['kind']!r}")
        return cls(
            int(data["seq"]),
            data["kind"],
            OutPoint.parse(data["outpoint"]),
            data["spending_txid"],
            data.get("block_height"),
            data.get("block_hash"),
        )


class EventJournal:
    """Numbered events and the watcher state that produced them.

    ``path=None`` keeps everything in memory (tests, a single process that does
    not need to survive a restart).
    """

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._events: list[ChainEvent] = []
        self.state: dict[str, Any] | None = None
        self.last_seq = 0
        self.first_seq = 1  # oldest seq still kept
        self.dropped_lines = 0
        if self.path is not None and self.path.exists():
            self._load()

    def _load(self) -> None:
        assert self.path is not None
        raw = self.path.read_bytes()
        pending: list[ChainEvent] = []
        good_end = 0
        offset = 0
        for line in raw.splitlines(keepends=True):
            offset += len(line)
            if not line.endswith(b"\n"):
                break  # torn write
            try:
                data = json.loads(line)
            except ValueError:
                break
            if "state" in data:
                self._events += pending
                pending = []
                self.state = data["state"]
                self.last_seq = int(data["seq"])
                self.first_seq = int(data.get("first_seq", self.first_seq))
                good_end = offset
            else:
                pending.append(ChainEvent.from_json(data))
        if good_end < len(raw):
            self.dropped_lines = raw[good_end:].count(b"\n") + (not raw.endswith(b"\n"))
            with self.path.open("r+b") as handle:  # forget the unfinished batch
                handle.truncate(good_end)

    def append(self, events: Iterable[SpendEvent], state: dict[str, Any]) -> list[ChainEvent]:
        """Number ``events`` and store them with ``state`` as one batch."""
        numbered = [
            ChainEvent(
                self.last_seq + i,
                e.kind,
                e.outpoint,
                e.spending_txid,
                e.block_height,
                e.block_hash,
            )
            for i, e in enumerate(events, start=1)
        ]
        last = numbered[-1].seq if numbered else self.last_seq
        if self.path is not None:
            lines = [json.dumps(e.to_json(), sort_keys=True) for e in numbered]
            lines.append(json.dumps({"state": state, "seq": last, "first_seq": self.first_seq}))
            with self.path.open("ab") as handle:
                handle.write(("\n".join(lines) + "\n").encode())
                handle.flush()
                os.fsync(handle.fileno())
        self._events += numbered
        self.state = state
        self.last_seq = last
        return numbered

    def read(self, after_seq: int = 0, limit: int | None = None) -> list[ChainEvent]:
        if after_seq < self.first_seq - 1:
            raise CursorTooOld(f"events up to {self.first_seq - 1} were compacted")
        if after_seq > self.last_seq:
            raise ValueError(f"cursor {after_seq} is ahead of the journal ({self.last_seq})")
        start = next((i for i, e in enumerate(self._events) if e.seq > after_seq), None)
        if start is None:
            return []
        end = None if limit is None else start + limit
        return self._events[start:end]

    def compact(self, keep_after_seq: int) -> int:
        """Drop events up to ``keep_after_seq``; returns how many were dropped."""
        keep_after_seq = min(keep_after_seq, self.last_seq)
        kept = [e for e in self._events if e.seq > keep_after_seq]
        dropped = len(self._events) - len(kept)
        self.first_seq = max(self.first_seq, keep_after_seq + 1)
        if self.path is not None and self.state is not None:
            tmp = self.path.with_suffix(self.path.suffix + ".tmp")
            lines = [json.dumps(e.to_json(), sort_keys=True) for e in kept]
            lines.append(
                json.dumps({"state": self.state, "seq": self.last_seq, "first_seq": self.first_seq})
            )
            with tmp.open("wb") as handle:
                handle.write(("\n".join(lines) + "\n").encode())
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        self._events = kept
        return dropped


class ChainEventFeed:
    """A watcher whose spends become numbered, journalled events."""

    def __init__(
        self,
        rpc: Rpc,
        journal: EventJournal | None = None,
        *,
        outpoints: Iterable[OutPoint | str] = (),
        start_height: int | None = None,
    ) -> None:
        self.journal = journal or EventJournal()
        self._cond = threading.Condition()
        saved = self.journal.state
        if saved is not None:
            self.watcher = SpendWatcher.restore(rpc, saved["watcher"])
            self._followed_at = int(saved["followed_at"])
            self.resumed = True
        else:
            self.watcher = SpendWatcher(rpc, outpoints, start_height=start_height)
            self._followed_at = self.watcher.next_height
            self.resumed = False
            self._commit([])

    def _state(self) -> dict[str, Any]:
        return {"watcher": self.watcher.snapshot(), "followed_at": self._followed_at}

    def _commit(self, events: list[SpendEvent], *, force: bool = True) -> list[ChainEvent]:
        with self._cond:
            state = self._state()
            if not events and not force and state == self.journal.state:
                return []
            numbered = self.journal.append(events, state)
            if numbered:
                self._cond.notify_all()
            return numbered

    # --- Producing -------------------------------------------------------------------

    def poll(self) -> list[ChainEvent]:
        """Poll the node once; new events are journalled before they are returned."""
        return self._commit(self.watcher.poll(), force=False)

    def follow(self, outpoints: Iterable[Any]) -> list[ChainEvent]:
        """Watch exactly ``outpoints``. Ones not watched before are searched for in
        the blocks scanned since the previous ``follow``; spends found there are
        returned (and journalled) as events."""
        wanted = {_outpoint(o) for o in outpoints}
        have = self.watcher.watched
        for outpoint in have - wanted:
            self.watcher.unwatch(outpoint)
        found = self.watcher.rescan(wanted - have, self._followed_at) if wanted - have else []
        self._followed_at = self.watcher.next_height
        return self._commit(found, force=False)

    def run(
        self,
        *,
        interval_s: float = 10,
        stop: threading.Event | None = None,
        sleep: Callable[[float], Any] | None = None,
        on_error: Callable[[Exception], None] | None = None,
    ) -> None:
        """Poll until ``stop`` is set; consumers pick the events up with ``wait``."""
        stop = stop or threading.Event()
        sleep = sleep or stop.wait
        while not stop.is_set():
            try:
                self.poll()
            except (OSError, RuntimeError) as exc:
                if on_error is None:
                    raise
                on_error(exc)
            sleep(interval_s)

    # --- Consuming -------------------------------------------------------------------

    @property
    def last_seq(self) -> int:
        return self.journal.last_seq

    def read(self, after_seq: int = 0, limit: int | None = None) -> list[ChainEvent]:
        with self._cond:
            return self.journal.read(after_seq, limit)

    def wait(
        self, after_seq: int, timeout: float | None = None, limit: int | None = None
    ) -> list[ChainEvent]:
        """Events after ``after_seq``, waiting up to ``timeout`` seconds for some."""
        with self._cond:
            self._cond.wait_for(lambda: self.journal.last_seq > after_seq, timeout)
            return self.journal.read(after_seq, limit)
