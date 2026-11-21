"""Ticket response model (contracts/openapi.yaml#/components/schemas/Ticket)."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

Outpoint = Annotated[str, Field(pattern=r"^[0-9a-f]{64}:[0-9]{1,10}$")]
PubKey = Annotated[str, Field(pattern=r"^0[23][0-9a-f]{64}$")]


class TicketHistoryEntry(BaseModel):
    """One output in the ticket's life and the transaction that created it (API-05)."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["mint", "assignment", "transfer"]
    txid: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    outpoint: Outpoint
    holder_pubkey: PubKey | None = None
    at: str | None = None
    block_height: Annotated[int, Field(ge=0)] | None = None
    price: Annotated[float, Field(ge=0)] | None = None
    spent: bool


class Ticket(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: Outpoint
    iri: str | None = None
    event_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
    outpoint: Outpoint
    status: Literal["unassigned", "assigned", "used", "void"]
    holder_pubkey: PubKey | None = None
    transfer_count: Annotated[int, Field(ge=0, le=3)]
    lock_height: Annotated[int, Field(ge=0)] | None = None
    checked_in_at: str | None = None
    history: list[TicketHistoryEntry] | None = None
    replaced_by: Outpoint | None = None
    replaces: Outpoint | None = None
    released_txid: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")] | None = None
    released_at: str | None = None


class TicketReissue(BaseModel):
    """POST /tickets/{id}/reissue: the voided ticket and its replacement (API-05)."""

    model_config = ConfigDict(extra="forbid")

    voided_outpoint: Outpoint
    replacement_txid: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    replacement_vout: Annotated[int, Field(ge=0)]
    voided: Ticket
    replacement: Ticket


class SouvenirStatus(BaseModel):
    """GET /tickets/{id}/souvenir: the holder-only path of the ticket script (WALLET-14)."""

    model_config = ConfigDict(extra="forbid")

    ticket_id: Outpoint
    outpoint: Outpoint
    holder_pubkey: PubKey
    lock_height: Annotated[int, Field(ge=0)]
    tip_height: Annotated[int, Field(ge=0)]
    blocks_left: Annotated[int, Field(ge=0)]
    open: bool
    witness_script_hex: Annotated[str, Field(pattern=r"^[0-9a-f]+$")]
    value_sat: Annotated[int, Field(ge=1)]
    released_txid: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")] | None = None
