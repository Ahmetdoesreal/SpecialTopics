"""Keep the store's ticket outputs in step with the chain (DATA-05).

The chain service's watcher (CHAIN-12, ``SpendWatcher``) polls bitcoind and
reports spends of watched outpoints as events with ``kind`` ("mempool",
"confirmed" or "reorged"), ``outpoint`` (txid + vout), ``spending_txid`` and,
for blocks, ``block_height``/``block_hash``. ``UtxoSync.apply`` turns each
event into store updates:

- **mempool**: the output's chain state becomes ``pending`` with the spender
  (``replaced`` if a different transaction now spends it, as with RBF).
- **confirmed**, spender already recorded as a move (the API records
  assignments and transfers before broadcasting): the chain state becomes
  ``confirmed``; the ticket's current outpoint is the move's new output, which
  is now watched instead.
- **confirmed**, spender not recorded: the output left the system without the
  club (for example the holder's own spend after the lock height). It is
  marked spent by a ``ct:ExternalSpend`` activity in ``/tx/{txid}``, so it is no
  longer an unspent ticket output.
- **confirmed** by a different transaction than the recorded move: a
  ``conflict`` (double spend); the store is not changed beyond the chain state.
- **reorged**: the confirmation is undone; an external spend written by the
  sync is deleted again. Only the confirmation the event names is undone: a
  reorg event for another spender or another block (late, repeated or out of
  order) is ``ignored`` (DATA-06).
- **dropped** (DATA-06): a pending spend left the mempool unconfirmed. The
  state becomes ``dropped`` (kept, so an operator sees it); a later mempool
  or confirmed event for the output replaces it.

Unconfirmed and reorged states (DATA-06): every pending spend records when it
was first seen (``ct:seenAt``). ``attention()`` lists what needs a person:
spends ``stuck`` in the mempool longer than ``STUCK_AFTER_S``, ``dropped``
ones, and ``conflict`` (a recorded move whose output was spent by another
transaction). ``move_status(ticket)`` says whether the ticket's latest move is
confirmed on the chain.

Chain state lives in one named graph, ``/chain/state``; provenance graphs are
never rewritten. Events for outputs that are not ticket outputs are ignored.

Two ways to get the events: ``sync_once`` polls a watcher in this process;
``consume`` reads the chain service's numbered events (CHAIN-13,
``ChainEventFeed``) after the last one applied. That number, the sync cursor,
is kept in the chain state graph and moved after every event, so a restarted
sync continues where it stopped. Applying an event again is harmless, so a
crash between applying one and moving the cursor repeats at most that event.
After each batch the feed is told what to watch (``follow``).
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Protocol

from campus_tickets_model.iri import Outpoint, output_iri, tx_iri
from campus_tickets_model.jsonld import BASE_IRI
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT
from rdflib import RDF, Graph, Literal
from rdflib.namespace import XSD

from campus_tickets_data.provenance import ProvenanceLog
from campus_tickets_data.repositories import PREFIXES, TicketOutputRepository
from campus_tickets_data.store import TicketStore

CHAIN_STATE_GRAPH = f"{BASE_IRI}chain/state"
REORG_DEPTH = 6  # confirmed spends stay watched this many blocks, so a reorg is still seen
PENDING = "pending"
CONFIRMED = "confirmed"
DROPPED = "dropped"
STUCK_AFTER_S = 6 * 3600  # an unconfirmed spend older than this needs a fee bump or a look


class SpendEventLike(Protocol):
    kind: str
    outpoint: Any  # campus_tickets_chain.psbt.OutPoint, an Outpoint or "txid:vout"
    spending_txid: str
    block_height: int | None
    block_hash: str | None


class FeedLike(Protocol):
    """``campus_tickets_chain.events.ChainEventFeed`` as seen from here."""

    def read(self, after_seq: int = 0, limit: int | None = None) -> list[Any]: ...
    def follow(self, outpoints: Iterable[Any]) -> list[Any]: ...


class WatcherLike(Protocol):
    def poll(self) -> list[Any]: ...
    def watch(self, outpoint: Any) -> None: ...
    def unwatch(self, outpoint: Any) -> None: ...
    @property
    def watched(self) -> set[Any]: ...


@dataclass(frozen=True)
class ChainState:
    outpoint: Outpoint
    status: str  # "pending", "dropped" or "confirmed"
    spending_txid: str
    block_height: int | None = None
    block_hash: str | None = None
    seen_at: datetime | None = None  # first seen unconfirmed (pending, dropped)


@dataclass(frozen=True)
class Attention:
    """A spend a person should look at (DATA-06). ``reason``: stuck, dropped or conflict;
    ``recorded_txid``: the move the store recorded (conflict), ``since``: first seen."""

    reason: str
    outpoint: Outpoint
    ticket: Outpoint
    spending_txid: str
    recorded_txid: str | None = None
    since: datetime | None = None


@dataclass(frozen=True)
class SyncResult:
    """What one event did. ``action`` is pending, replaced, dropped, confirmed,
    external_spend, conflict, reorged or ignored; ``current`` is the ticket's
    current outpoint after it."""

    action: str
    outpoint: Outpoint
    spending_txid: str
    ticket: Outpoint | None = None
    current: Outpoint | None = None


def _to_outpoint(value: Any) -> Outpoint:
    if isinstance(value, Outpoint):
        return value
    if isinstance(value, str):
        return Outpoint.parse(value)
    return Outpoint(value.txid, value.vout)


def _external_spend_graph(txid: str, spent: Outpoint, height: int | None, block: str | None):
    graph = Graph()
    activity = tx_iri(txid)
    graph.add((activity, RDF.type, PROV.Activity))
    graph.add((activity, RDF.type, CT.ExternalSpend))
    graph.add((activity, CT.txid, Literal(txid)))
    if height is not None:
        graph.add((activity, CT.blockHeight, Literal(height, datatype=XSD.integer)))
    if block is not None:
        graph.add((activity, CT.blockHash, Literal(block)))
    graph.add((output_iri(spent), PROV.wasInvalidatedBy, activity))
    return graph


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _parse_time(value: str | None) -> datetime | None:
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def _state_update(state: ChainState | None, outpoint: Outpoint) -> str:
    """The update that sets (or, for None, clears) an output's chain state."""
    node = f"<{output_iri(outpoint)}>"
    triples = ""
    if state is not None:
        triples = (
            f'{node} <{CT.chainStatus}> "{state.status}" ; '
            f'<{CT.spendingTxid}> "{state.spending_txid}"'
        )
        if state.block_height is not None:
            triples += f' ; <{CT.blockHeight}> "{state.block_height}"^^<{XSD.integer}>'
        if state.block_hash is not None:
            triples += f' ; <{CT.blockHash}> "{state.block_hash}"'
        if state.seen_at is not None:
            triples += f' ; <{CT.seenAt}> "{_iso(state.seen_at)}"^^<{XSD.dateTime}>'
        triples += " ."
    graph = f"<{CHAIN_STATE_GRAPH}>"
    return (
        f"DELETE {{ GRAPH {graph} {{ {node} ?p ?o }} }} "
        f"WHERE {{ GRAPH {graph} {{ {node} ?p ?o }} }}"
        + (f" ;\nINSERT DATA {{ GRAPH {graph} {{ {triples} }} }}" if triples else "")
    )


class UtxoSync:
    """Applies chain spend events to a TicketStore."""

    def __init__(self, store: TicketStore, *, clock: Callable[[], float] = time.time) -> None:
        self.store = store
        self.clock = clock
        self.outputs = TicketOutputRepository(store)
        self.provenance = ProvenanceLog(store)
        self._lock = store.write_lock  # one writer at a time per store (DATA-03)

    # --- Chain state -----------------------------------------------------------------

    def state(self, outpoint: Outpoint | str) -> ChainState | None:
        op = _to_outpoint(outpoint)
        rows = self.store.select(
            PREFIXES
            + "SELECT ?status ?txid ?height ?block ?seen WHERE { GRAPH <"
            + CHAIN_STATE_GRAPH
            + f"> {{ <{output_iri(op)}> ct:chainStatus ?status ; ct:spendingTxid ?txid .\n"
            + f"  OPTIONAL {{ <{output_iri(op)}> ct:blockHeight ?height }}\n"
            + f"  OPTIONAL {{ <{output_iri(op)}> ct:seenAt ?seen }}\n"
            + f"  OPTIONAL {{ <{output_iri(op)}> ct:blockHash ?block }} }} }}"
        )
        if not rows:
            return None
        row = rows[0]
        height = row["height"]
        return ChainState(
            op,
            row["status"],
            row["txid"],
            int(height) if height else None,
            row["block"],
            _parse_time(row["seen"]),
        )

    def states(self) -> list[ChainState]:
        """Every output's chain state, by outpoint."""
        rows = self.store.select(
            PREFIXES
            + "SELECT ?out ?status ?txid ?height ?block ?seen WHERE "
            + f"{{ GRAPH <{CHAIN_STATE_GRAPH}> "
            + "{ ?out ct:chainStatus ?status ; ct:spendingTxid ?txid .\n"
            + "  OPTIONAL { ?out ct:blockHeight ?height }\n"
            + "  OPTIONAL { ?out ct:seenAt ?seen }\n"
            + "  OPTIONAL { ?out ct:blockHash ?block } } }"
        )
        prefix = str(output_iri("00" * 32 + ":0"))[: -len("00" * 32 + ":0")]
        return sorted(
            (
                ChainState(
                    Outpoint.parse(row["out"].removeprefix(prefix)),
                    row["status"],
                    row["txid"],
                    int(row["height"]) if row["height"] else None,
                    row["block"],
                    _parse_time(row["seen"]),
                )
                for row in rows
            ),
            key=lambda state: state.outpoint,
        )

    def _now(self) -> datetime:
        return datetime.fromtimestamp(self.clock(), UTC).replace(microsecond=0)

    def _set_state(self, state: ChainState | None, outpoint: Outpoint) -> None:
        self.store.update(_state_update(state, outpoint))

    def _confirmed_outpoints(self) -> dict[Outpoint, int | None]:
        """Outputs whose spend is confirmed, with the block height of the spend."""
        rows = self.store.select(
            PREFIXES
            + f"SELECT ?out ?height WHERE {{ GRAPH <{CHAIN_STATE_GRAPH}> {{ ?out ct:chainStatus "
            + f'"{CONFIRMED}" OPTIONAL {{ ?out ct:blockHeight ?height }} }} }}'
        )
        prefix = str(output_iri("00" * 32 + ":0"))[: -len("00" * 32 + ":0")]
        return {
            Outpoint.parse(row["out"].removeprefix(prefix)): (
                int(row["height"]) if row["height"] else None
            )
            for row in rows
        }

    # --- What to watch -------------------------------------------------------------

    def watch_list(
        self, *, tip_height: int | None = None, reorg_depth: int = REORG_DEPTH
    ) -> list[Outpoint]:
        """Ticket outputs to watch: unspent ones, those a recorded move spends but the
        chain has not confirmed, and (given ``tip_height``) those whose spend is
        confirmed less than ``reorg_depth`` blocks deep, so the watcher can report a
        reorg of it."""
        confirmed = self._confirmed_outpoints()

        def shallow(outpoint: Outpoint) -> bool:
            height = confirmed[outpoint]
            return tip_height is not None and (height is None or tip_height - height < reorg_depth)

        return sorted(
            record.outpoint
            for record in self.outputs.all()
            if record.outpoint not in confirmed or shallow(record.outpoint)
        )

    def _external(self, txid: str) -> bool:
        return self.store.ask(
            PREFIXES + f"ASK {{ GRAPH <{tx_iri(txid)}> {{ <{tx_iri(txid)}> a ct:ExternalSpend }} }}"
        )

    # --- Events ----------------------------------------------------------------------

    def apply(self, event: SpendEventLike) -> SyncResult:
        outpoint = _to_outpoint(event.outpoint)
        spender = event.spending_txid.lower()
        with self._lock:
            record = self.outputs.get(outpoint)
            if record is None:
                return SyncResult("ignored", outpoint, spender)
            ticket = record.ticket
            if event.kind == "mempool":
                return self._mempool(outpoint, spender, ticket)
            if event.kind == "dropped":
                return self._dropped(outpoint, spender, ticket)
            if event.kind == "confirmed":
                return self._confirmed(event, outpoint, spender, ticket, record.spent_by)
            if event.kind == "reorged":
                return self._reorged(outpoint, spender, ticket, event.block_hash)
            raise ValueError(f"unknown event kind {event.kind!r}")

    def apply_all(self, events: Iterable[SpendEventLike]) -> list[SyncResult]:
        return [self.apply(event) for event in events]

    def _current(self, ticket: Outpoint) -> Outpoint | None:
        entry = self.provenance.current(ticket)
        if entry is None or (entry.spent and self._spent_externally(entry.outpoint)):
            return None  # the ticket left the system
        return entry.outpoint

    def _spent_externally(self, outpoint: Outpoint) -> bool:
        record = self.outputs.get(outpoint)
        return (
            record is not None and record.spent_by is not None and self._external(record.spent_by)
        )

    def _mempool(self, outpoint: Outpoint, spender: str, ticket: Outpoint) -> SyncResult:
        previous = self.state(outpoint)
        if previous is not None and previous.status == CONFIRMED:
            return SyncResult("ignored", outpoint, spender, ticket, self._current(ticket))
        # The same spend seen again (repeated event, back after being dropped) keeps
        # its first sighting, so a spend stuck for hours is not made young again.
        same = previous is not None and previous.spending_txid == spender
        seen = previous.seen_at if same and previous.seen_at else self._now()
        self._set_state(ChainState(outpoint, PENDING, spender, seen_at=seen), outpoint)
        action = "replaced" if previous and not same else PENDING
        return SyncResult(action, outpoint, spender, ticket, self._current(ticket))

    def _dropped(self, outpoint: Outpoint, spender: str, ticket: Outpoint) -> SyncResult:
        previous = self.state(outpoint)
        if previous is None or previous.status != PENDING or previous.spending_txid != spender:
            # Confirmed meanwhile, replaced by another spend, or never seen: nothing to undo.
            return SyncResult("ignored", outpoint, spender, ticket, self._current(ticket))
        state = ChainState(outpoint, DROPPED, spender, seen_at=previous.seen_at or self._now())
        self._set_state(state, outpoint)
        return SyncResult(DROPPED, outpoint, spender, ticket, self._current(ticket))

    def _confirmed(
        self, event, outpoint: Outpoint, spender: str, ticket: Outpoint, recorded: str | None
    ) -> SyncResult:
        state = ChainState(outpoint, CONFIRMED, spender, event.block_height, event.block_hash)
        if recorded is not None and recorded != spender and self._external(recorded):
            recorded = None  # an external spend this sync wrote earlier, not a recorded move
        if recorded is not None and recorded != spender:
            self._set_state(state, outpoint)
            return SyncResult("conflict", outpoint, spender, ticket, self._current(ticket))
        action = CONFIRMED
        previous = self.state(outpoint)
        # The external spend and the chain state land together or not at all (DATA-03).
        with self.store.transaction() as transaction:
            if (
                previous is not None
                and previous.status == CONFIRMED
                and previous.spending_txid != spender
            ):
                # Confirmed by another transaction than the one on record, without a
                # reorg event in between (missed, or deeper than the watcher keeps):
                # the old spend is gone from the chain, so its record goes too (DATA-06).
                self._undo_external(transaction, outpoint, previous.spending_txid)
            if recorded is None:
                # Adds to the graph if the same transaction spent other ticket outputs.
                graph = _external_spend_graph(
                    spender, outpoint, event.block_height, event.block_hash
                )
                transaction.insert_graph(str(tx_iri(spender)), graph)
                action = "external_spend"
            transaction.update(_state_update(state, outpoint))
        return SyncResult(action, outpoint, spender, ticket, self._current(ticket))

    def _reorged(
        self, outpoint: Outpoint, spender: str, ticket: Outpoint, block_hash: str | None
    ) -> SyncResult:
        previous = self.state(outpoint)
        undoes = (
            previous is not None
            and previous.status == CONFIRMED
            and previous.spending_txid == spender
            and (block_hash is None or previous.block_hash in (None, block_hash))
        )
        if not undoes:
            # Not the confirmation the store holds (DATA-06): a repeated or late event,
            # or one for a block the spend has since been confirmed again outside of.
            return SyncResult("ignored", outpoint, spender, ticket, self._current(ticket))
        # One transaction (DATA-03): undo the external spend of this output and
        # clear the chain state.
        with self.store.transaction() as transaction:
            self._undo_external(transaction, outpoint, spender)
            transaction.update(_state_update(None, outpoint))
        return SyncResult("reorged", outpoint, spender, ticket, self._current(ticket))

    def _undo_external(self, transaction, outpoint: Outpoint, spender: str) -> None:
        """Remove ``outpoint``'s external spend by ``spender``; drop the spend's graph
        when it spends nothing else. The write lock is held (apply), so the ASK
        still holds when the transaction is written."""
        if not self._external(spender):
            return
        node = f"<{output_iri(outpoint)}>"
        graph = f"<{tx_iri(spender)}>"
        spends_more = self.store.ask(
            PREFIXES + f"ASK {{ GRAPH {graph} {{ ?out prov:wasInvalidatedBy {graph} "
            f"FILTER(?out != {node}) }} }}"
        )
        if spends_more:
            transaction.update(
                f"DELETE DATA {{ GRAPH {graph} {{ {node} <{PROV.wasInvalidatedBy}> {graph} }} }}"
            )
        else:
            transaction.drop(str(tx_iri(spender)))

    # --- What needs a person (DATA-06) -------------------------------------------------

    def attention(
        self, *, stuck_after_s: float = STUCK_AFTER_S, now: datetime | None = None
    ) -> list[Attention]:
        """Spends to look at: stuck in the mempool, dropped from it, or in conflict
        with the recorded move. Sorted by reason, then outpoint."""
        now = now or self._now()
        records = {record.outpoint: record for record in self.outputs.all()}
        found = []
        for state in self.states():
            record = records.get(state.outpoint)
            if record is None:
                continue
            recorded = record.spent_by
            if recorded is not None and recorded != state.spending_txid:
                reason = "conflict"
            elif state.status == DROPPED:
                reason = DROPPED
            elif (
                state.status == PENDING
                and state.seen_at is not None
                and (now - state.seen_at).total_seconds() > stuck_after_s
            ):
                reason = "stuck"
            else:
                continue
            found.append(
                Attention(
                    reason,
                    state.outpoint,
                    record.ticket,
                    state.spending_txid,
                    recorded if reason == "conflict" else None,
                    state.seen_at,
                )
            )
        return sorted(found, key=lambda a: (a.reason, a.outpoint))

    def move_status(self, ticket: Outpoint | str) -> str | None:
        """The chain state of the ticket's latest recorded move: ``confirmed``,
        ``pending``, ``dropped``, ``unseen`` (not on the chain yet), ``replaced``
        (another unconfirmed spend of the same output) or ``conflict`` (another
        spend was mined);
        None for a ticket that has not moved since its mint (or is unknown)."""
        history = self.provenance.history(ticket)
        if len(history) < 2:
            return None
        spent = history[-2].outpoint  # the output the latest move spent
        move_txid = history[-1].txid
        state = self.state(spent)
        if state is None:
            return "unseen"
        if state.spending_txid != move_txid:
            # Another transaction spends the output: mined (conflict) or only seen.
            return "conflict" if state.status == CONFIRMED else "replaced"
        return state.status

    # --- Chain service events (CHAIN-13) ---------------------------------------------

    def cursor(self) -> int:
        """The sequence number of the last chain event applied (0: none yet)."""
        rows = self.store.select(
            PREFIXES
            + f"SELECT ?seq WHERE {{ GRAPH <{CHAIN_STATE_GRAPH}> "
            + f"{{ <{CHAIN_STATE_GRAPH}> ct:syncCursor ?seq }} }}"
        )
        return int(rows[0]["seq"]) if rows else 0

    def _set_cursor(self, seq: int) -> None:
        graph = node = f"<{CHAIN_STATE_GRAPH}>"
        value = f'"{seq}"^^<{XSD.integer}>'
        self.store.update(
            f"DELETE {{ GRAPH {graph} {{ {node} <{CT.syncCursor}> ?seq }} }} "
            f"WHERE {{ GRAPH {graph} {{ {node} <{CT.syncCursor}> ?seq }} }} ;\n"
            f"INSERT DATA {{ GRAPH {graph} {{ {node} <{CT.syncCursor}> {value} }} }}"
        )

    def consume(
        self, feed: FeedLike, *, tip_height: int | None = None, limit: int = 500
    ) -> list[SyncResult]:
        """Apply the feed's events after the cursor (at most ``limit``), then make
        the feed watch ``watch_list``. Events the follow turns up (spends of new
        outputs in blocks already scanned) are applied in the same call."""
        results: list[SyncResult] = []
        for _ in range(2):  # the second round applies what ``follow`` found
            for event in feed.read(self.cursor(), limit):
                results.append(self.apply(event))
                self._set_cursor(event.seq)
            found = feed.follow(self.watch_list(tip_height=tip_height))
            if not found:
                break
        return results

    # --- Polling (CHAIN-12) -----------------------------------------------------------

    def follow(self, watcher: WatcherLike, *, tip_height: int | None = None) -> None:
        """Make ``watcher`` watch exactly the outputs in ``watch_list``."""
        wanted = {str(o) for o in self.watch_list(tip_height=tip_height)}
        have = {str(o) for o in watcher.watched}
        for outpoint in sorted(wanted - have):
            watcher.watch(outpoint)
        for outpoint in sorted(have - wanted):
            watcher.unwatch(outpoint)

    def sync_once(self, watcher: WatcherLike) -> list[SyncResult]:
        """Poll once, apply the events, then follow new current outputs.

        A move's new output is watched from the next poll on; the watcher scans
        blocks in order, so a spend of it in a later block is not missed.
        """
        rpc = getattr(watcher, "rpc", None)  # SpendWatcher: ask its node for the tip

        def tip() -> int | None:
            return rpc.call("getblockcount") if rpc is not None else None

        self.follow(watcher, tip_height=tip())
        results = self.apply_all(watcher.poll())
        self.follow(watcher, tip_height=tip())
        return results
