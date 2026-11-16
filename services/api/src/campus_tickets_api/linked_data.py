"""IRI dereferencing (API-05): ``/ticket/{txid}:{vout}`` and ``/tx/{txid}``.

The project IRIs (MODEL-06) are served here as RDF documents (MODEL-07), so a
ticket IRI found in a JSON-LD record can be followed. JSON-LD unless the
``Accept`` header asks for Turtle or N-Triples; ``application/json`` gets JSON-LD.
"""

from __future__ import annotations

import re
from typing import Annotated

from fastapi import APIRouter, Path, Request

from campus_tickets_api import documents
from campus_tickets_api.problems import not_found
from campus_tickets_api.tickets.repository import TicketNotFoundError

router = APIRouter(tags=["linked data"])
PROBLEM = {"content": {"application/problem+json": {}}}
TXID = re.compile(r"^[0-9a-f]{64}$")


@router.get(
    "/ticket/{ticket_id}",
    operation_id="getTicketDocument",
    summary="The ticket IRI's RDF document: current state and PROV-O history",
    responses={200: documents.rdf_content("Ticket document"), 404: PROBLEM, 406: PROBLEM},
)
def get_ticket_document(
    request: Request, ticket_id: Annotated[str, Path(description="Mint outpoint txid:vout")]
):
    media_type = documents.choose(request, documents.RDF_TYPES)
    try:
        ticket = request.app.state.tickets.get(ticket_id)
    except TicketNotFoundError:
        raise not_found(f"No ticket with id {ticket_id}") from None
    document = documents.ticket_document(request.app.state.store, ticket)
    return documents.rdf_response(document, media_type)


@router.get(
    "/tx/{txid}",
    operation_id="getTransactionDocument",
    summary="A mint, assignment or transfer transaction's RDF document",
    responses={200: documents.rdf_content("Transaction document"), 404: PROBLEM, 406: PROBLEM},
)
def get_transaction_document(request: Request, txid: Annotated[str, Path()]):
    media_type = documents.choose(request, documents.RDF_TYPES)
    if not TXID.fullmatch(txid):
        raise not_found(f"No transaction {txid}")
    document = documents.tx_document(request.app.state.store, txid)
    return documents.rdf_response(documents.require(document, f"transaction {txid}"), media_type)
