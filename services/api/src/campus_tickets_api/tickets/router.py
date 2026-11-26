"""/tickets endpoints (operationIds listTickets, getTicket, assignTicket)."""

from __future__ import annotations

import logging
import re
import threading
from datetime import UTC, datetime
from typing import Annotated, Any

from campus_tickets_model.iri import ticket_iri
from fastapi import APIRouter, Body, Path, Query, Request, Response

from campus_tickets_api import documents
from campus_tickets_api.auth import auth_responses, protected
from campus_tickets_api.chain import ChainError, lock_height_for
from campus_tickets_api.events.validation import parse_date_time
from campus_tickets_api.paging import PAGE_HEADERS, describe, page_request, paginate
from campus_tickets_api.problems import ProblemError, conflict, not_found, validation_failed
from campus_tickets_api.recovery import PendingAssignment
from campus_tickets_api.tickets import reissue as reissue_record
from campus_tickets_api.tickets import souvenir
from campus_tickets_api.tickets.models import SouvenirStatus, Ticket, TicketReissue
from campus_tickets_api.tickets.repository import TicketNotFoundError

log = logging.getLogger(__name__)
router = APIRouter(prefix="/tickets", tags=["tickets"])
PROBLEM = {"content": {"application/problem+json": {}}}
SLUG = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
PUBKEY = re.compile(r"^0[23][0-9a-f]{64}$")
TicketId = Annotated[str, Path(description="Mint outpoint txid:vout")]
ASSIGN_BODY = {
    "requestBody": {
        "required": True,
        "content": {
            "application/json": {
                "schema": {
                    "type": "object",
                    "required": ["holder_pubkey"],
                    "properties": {"holder_pubkey": {"$ref": "#/components/schemas/PubKey"}},
                    "additionalProperties": False,
                },
            }
        },
    }
}
# Assignment spends a chain output; serialize it so one ticket is never moved twice.
_assign_lock = threading.Lock()


def _public(ticket: dict[str, Any]) -> dict[str, Any]:
    return {**ticket, "iri": str(ticket_iri(ticket["id"]))}


def _query_error(name: str, message: str) -> ProblemError:
    return validation_failed([{"field": name, "code": "invalid", "message": message}])


@router.get(
    "",
    operation_id="listTickets",
    summary="List tickets, optionally filtered by event or holder key",
    response_model=list[Ticket],
    response_model_exclude_unset=True,
    responses={200: {"headers": PAGE_HEADERS}, 422: PROBLEM},
)
def list_tickets(
    request: Request,
    response: Response,
    event_id: Annotated[str | None, Query()] = None,
    holder_pubkey: Annotated[str | None, Query()] = None,
    limit: Annotated[str | None, Query()] = None,
    cursor: Annotated[str | None, Query()] = None,
):
    # Field names (not JSON pointers): these are query parameters, not body fields.
    if event_id is not None and not SLUG.fullmatch(event_id):
        raise _query_error("event_id", "event_id must be a slug")
    if holder_pubkey is not None and not PUBKEY.fullmatch(holder_pubkey):
        raise _query_error("holder_pubkey", "holder_pubkey must be a compressed public key")
    wanted = page_request(limit, cursor)
    tickets = request.app.state.tickets.list(event_id=event_id, holder_pubkey=holder_pubkey)
    page = paginate(tickets, lambda t: (t["event_id"], t["id"]), wanted)
    describe(request, response, page, wanted.limit)
    return [_public(t) for t in page.items]


def _ticket(request: Request, ticket_id: str) -> dict[str, Any]:
    try:
        return request.app.state.tickets.get(ticket_id)
    except TicketNotFoundError:
        raise not_found(f"No ticket with id {ticket_id}") from None


@router.get(
    "/{ticket_id}",
    operation_id="getTicket",
    summary="Get a ticket with its transfer history, or its RDF document",
    description=(
        "JSON by default (Ticket with history). application/ld+json, text/turtle and "
        "application/n-triples give the ticket's RDF document (state + PROV-O history)."
    ),
    response_model=Ticket,
    response_model_exclude_unset=True,
    responses={
        200: {"content": {t: {"schema": {"type": "string"}} for t in documents.RDF_TYPES}},
        404: PROBLEM,
        406: PROBLEM,
    },
)
def get_ticket(request: Request, ticket_id: TicketId):
    media_type = documents.choose(request, documents.TICKET_TYPES)
    ticket = _ticket(request, ticket_id)
    if media_type != documents.JSON:
        document = documents.ticket_document(request.app.state.store, ticket)
        return documents.rdf_response(document, media_type)
    return {**_public(ticket), "history": history(request.app.state.provenance, ticket_id)}


def history(provenance, ticket_id: str) -> list[dict[str, Any]]:
    """The ticket's outputs from mint to now, as the contract's TicketHistoryEntry."""
    entries = []
    for entry in provenance.history(ticket_id):
        item: dict[str, Any] = {
            "kind": entry.kind,
            "txid": entry.txid,
            "outpoint": str(entry.outpoint),
            "holder_pubkey": entry.holder_pubkey,
            "at": entry.at.isoformat().replace("+00:00", "Z") if entry.at else None,
            "spent": entry.spent,
        }
        if entry.block_height is not None:
            item["block_height"] = entry.block_height
        if entry.price is not None:
            item["price"] = (
                int(entry.price) if entry.price == int(entry.price) else float(entry.price)
            )
        entries.append(item)
    return entries


def _check_assign_body(body: Any) -> str:
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key != "holder_pubkey"
    ]
    pubkey = body.get("holder_pubkey")
    if "holder_pubkey" not in body:
        errors.append(
            {"field": "/holder_pubkey", "code": "required", "message": "Field is required"}
        )
    elif not (isinstance(pubkey, str) and PUBKEY.fullmatch(pubkey)):
        errors.append(
            {
                "field": "/holder_pubkey",
                "code": "invalid_pubkey",
                "message": "holder_pubkey must be a compressed secp256k1 key (66 lower-case hex)",
            }
        )
    if errors:
        raise validation_failed(errors)
    return pubkey


@router.post(
    "/{ticket_id}/assign",
    operation_id="assignTicket",
    summary="Move an unassigned ticket to the buyer's P2WSH(holder + club, CLTV) output",
    description="The club signs alone; the buyer only provides a public key.",
    response_model=Ticket,
    response_model_exclude_unset=True,
    responses={
        404: PROBLEM,
        409: PROBLEM,
        422: PROBLEM,
        502: PROBLEM,
        503: PROBLEM,
        **auth_responses(),
    },
    **protected("organizer", openapi_extra=ASSIGN_BODY),
)
def assign_ticket(request: Request, ticket_id: TicketId, body: Annotated[Any, Body()]):
    state = request.app.state
    _ticket(request, ticket_id)  # 404 before 422
    holder_pubkey = _check_assign_body(body)
    with _assign_lock:
        ticket = _ticket(request, ticket_id)
        if ticket["status"] != "unassigned":
            raise conflict(
                "ticket_not_unassigned",
                f"ticket {ticket_id} is {ticket['status']}; "
                "only unassigned tickets can be assigned",
            )
        outpoint, lock_height = _resume_assignment(state, ticket_id, holder_pubkey)
        if outpoint is None:
            event = state.events.get(ticket["event_id"])
            ends_at = parse_date_time(event["ends_at"]).timestamp()
            try:
                lock_height = lock_height_for(state.chain.tip_height(), state.clock(), ends_at)
                outpoint = state.chain.assign(ticket["outpoint"], holder_pubkey, lock_height)
            except ChainError as exc:
                if exc.pending is not None:
                    state.pending_assignments.put(
                        ticket_id, PendingAssignment(exc.pending, holder_pubkey, lock_height)
                    )
                raise _assign_failed(exc) from None
        state.pending_assignments.pop(ticket_id)
        updated = state.tickets.update(
            ticket_id,
            outpoint=outpoint,
            holder_pubkey=holder_pubkey,
            status="assigned",
            lock_height=lock_height,
        )
        _record_move(state, "assignment", ticket, outpoint, holder_pubkey)
    return _public(updated)


def _resume_assignment(state, ticket_id: str, holder_pubkey: str) -> tuple[str | None, int | None]:
    """Finish an assignment whose broadcast outcome was unknown (API-06).

    Returns the new outpoint and lock height, or ``(None, None)`` when there is
    nothing pending (or the node refused the pending move): build a fresh one.
    """
    pending = state.pending_assignments.get(ticket_id)
    if pending is None:
        return None, None
    if pending.holder_pubkey != holder_pubkey:
        raise conflict(
            "assignment_pending",
            f"ticket {ticket_id} has an assignment to another key on its way to the chain; "
            "repeat that assignment to finish it",
        )
    try:
        return state.chain.resume_move(pending.move), pending.lock_height
    except ChainError as exc:
        if exc.code != "move_refused":
            raise _assign_failed(exc) from None
        log.warning("pending assignment of %s refused, building a new one: %s", ticket_id, exc)
        state.pending_assignments.pop(ticket_id)
        return None, None


def _assign_failed(exc: ChainError) -> ProblemError:
    if exc.code == "broadcast_unknown":
        return ProblemError(
            503,
            "chain_outcome_unknown",
            "Chain outcome unknown",
            detail=f"{exc}. Repeat the same request: it sends the same transaction.",
            headers={"Retry-After": "5"},
        )
    return ProblemError(502, "chain_error", "Chain operation failed", detail=str(exc))


def _record_move(state, kind: str, ticket: dict[str, Any], outpoint: str, holder: str) -> None:
    """Write the move to the PROV-O history (API-05). The chain move already happened,
    so a history that cannot take it is not an error for the caller: a ticket seeded
    without its mint is logged, and a store that is down gets the write later (API-06)."""
    txid, _, vout = outpoint.partition(":")
    state.history_backlog.record_move(
        kind,
        txid,
        mint_outpoint=ticket["id"],
        spent=ticket["outpoint"],
        vout=int(vout),
        holder_pubkey=holder,
        at=datetime.fromtimestamp(state.clock(), UTC),
    )


@router.post(
    "/{ticket_id}/reissue",
    operation_id="reissueTicket",
    summary="Void a lost ticket and mint a replacement output for it",
    description=(
        "For a holder who lost their key: the club mints one fresh ticket output "
        "(unassigned, assign it to the holder's new key), the old ticket becomes void "
        "with replaced_by, and the gate refuses it. Only an assigned, unused ticket."
    ),
    response_model=TicketReissue,
    response_model_exclude_unset=True,
    responses={404: PROBLEM, 409: PROBLEM, 502: PROBLEM, **auth_responses()},
    **protected("organizer"),
)
def reissue_ticket(request: Request, ticket_id: TicketId):
    state = request.app.state
    with _assign_lock:
        ticket = _ticket(request, ticket_id)
        if ticket["status"] != "assigned":
            code = {
                "used": "ticket_used",
                "void": "ticket_void",
                "unassigned": "ticket_not_assigned",
            }[ticket["status"]]
            raise conflict(
                code,
                f"ticket {ticket_id} is {ticket['status']}; only an assigned, unused ticket "
                "can be reissued",
            )
        try:
            reissued = state.chain.reissue(
                ticket["outpoint"], ticket.get("holder_pubkey"), ticket.get("lock_height")
            )
        except ChainError as exc:
            if exc.code == "output_spent":
                raise conflict("output_spent", str(exc)) from None
            raise ProblemError(
                502, "chain_error", "Chain operation failed", detail=str(exc)
            ) from None
        new_id = reissued.replacement_outpoint
        state.tickets.add(ticket_id=new_id, event_id=ticket["event_id"])
        replacement = state.tickets.update(new_id, replaces=ticket_id)
        voided = state.tickets.update(ticket_id, status="void", replaced_by=new_id)
        reissue_record.record(
            state.store,
            state.provenance,
            ticket,
            reissued,
            datetime.fromtimestamp(state.clock(), UTC),
        )
    return {
        "voided_outpoint": reissued.voided_outpoint,
        "replacement_txid": reissued.replacement_txid,
        "replacement_vout": reissued.replacement_vout,
        "voided": _public(voided),
        "replacement": _public(replacement),
    }


# --- Souvenir: the holder's own spend after the CLTV lock (WALLET-14) -------------

SOUVENIR_BODY = {
    "requestBody": {
        "required": True,
        "content": {"application/json": {"schema": {"$ref": "#/components/schemas/SouvenirSpend"}}},
    }
}


def _souvenir_ticket(request: Request, ticket_id: str) -> dict[str, Any]:
    ticket = _ticket(request, ticket_id)
    if ticket["status"] == "void":
        raise conflict("ticket_void", f"ticket {ticket_id} is void")
    if ticket["status"] == "unassigned" or not ticket.get("holder_pubkey"):
        raise conflict("ticket_not_assigned", f"ticket {ticket_id} has no holder yet")
    if ticket.get("lock_height") is None:
        raise conflict("no_lock_height", f"ticket {ticket_id} has no CLTV lock height")
    return ticket


def _tip(state) -> int:
    try:
        return state.chain.tip_height()
    except ChainError as exc:
        raise ProblemError(502, "chain_error", "Chain operation failed", detail=str(exc)) from None


def _check_souvenir_body(body: Any) -> str:
    if not isinstance(body, dict):
        raise validation_failed(
            [{"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}]
        )
    errors = [
        {"field": f"/{key}", "code": "unknown_field", "message": "Unknown field"}
        for key in body
        if key != "tx_hex"
    ]
    tx_hex = body.get("tx_hex")
    if "tx_hex" not in body:
        errors.append({"field": "/tx_hex", "code": "required", "message": "Field is required"})
    elif not (
        isinstance(tx_hex, str)
        and 0 < len(tx_hex) <= souvenir.MAX_TX_HEX
        and re.fullmatch(r"(?:[0-9a-f]{2})+", tx_hex)
    ):
        errors.append(
            {"field": "/tx_hex", "code": "invalid_tx", "message": "tx_hex must be lowercase hex"}
        )
    if errors:
        raise validation_failed(errors)
    return tx_hex


@router.get(
    "/{ticket_id}/souvenir",
    operation_id="getTicketSouvenir",
    summary="When the holder alone controls the ticket, and what to sign for it",
    response_model=SouvenirStatus,
    responses={404: PROBLEM, 409: PROBLEM, 502: PROBLEM},
)
def get_souvenir(request: Request, ticket_id: TicketId):
    state = request.app.state
    ticket = _souvenir_ticket(request, ticket_id)
    return souvenir.status(ticket, state.chain.club_pubkey, _tip(state))


@router.post(
    "/{ticket_id}/souvenir",
    operation_id="releaseTicketSouvenir",
    summary="Broadcast the holder's own spend of the ticket after its CLTV lock",
    description=(
        "The holder signed the ticket script's holder-only branch; the club is not "
        "needed. The ticket can no longer be transferred or used at a gate."
    ),
    response_model=Ticket,
    response_model_exclude_unset=True,
    responses={404: PROBLEM, 409: PROBLEM, 422: PROBLEM, 502: PROBLEM},
    openapi_extra=SOUVENIR_BODY,
)
def release_souvenir(request: Request, ticket_id: TicketId, body: Annotated[Any, Body()]):
    state = request.app.state
    _ticket(request, ticket_id)  # 404 before 422
    tx_hex = _check_souvenir_body(body)
    with _assign_lock:
        ticket = _souvenir_ticket(request, ticket_id)
        if ticket.get("released_txid"):
            raise conflict(
                "already_released",
                f"ticket {ticket_id} was already released in {ticket['released_txid']}",
            )
        tip = _tip(state)
        left = souvenir.blocks_until_open(int(ticket["lock_height"]), tip)
        if left:
            raise conflict(
                "lock_not_open",
                f"the holder-only path opens at height {ticket['lock_height']}, "
                f"{left} blocks from now",
            )
        try:
            souvenir.check_spend_tx(tx_hex, ticket, state.chain.club_pubkey, tip)
        except souvenir.SouvenirRefusal as exc:
            raise ProblemError(
                422,
                "invalid_tx",
                "The transaction is not this ticket's souvenir spend",
                detail=exc.message,
                errors=[{"field": "/tx_hex", "code": exc.code, "message": exc.message}],
            ) from None
        try:
            txid = state.chain.broadcast(tx_hex)
        except ChainError as exc:
            if exc.code == "output_spent":
                raise conflict("output_spent", str(exc)) from None
            raise ProblemError(
                502, "chain_error", "Chain operation failed", detail=str(exc)
            ) from None
        at = datetime.fromtimestamp(state.clock(), UTC).isoformat().replace("+00:00", "Z")
        updated = state.tickets.update(ticket_id, released_txid=txid, released_at=at)
    return _public(updated)
