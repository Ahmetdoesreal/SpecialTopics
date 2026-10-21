"""Pydantic models mirroring contracts/openapi.yaml (used for responses and /docs).

Requests are checked by events.validation instead, so error codes and JSON type
strictness match the contract and the panel exactly.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

Slug = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
Txid = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class EventInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=200)]
    venue: Annotated[str, Field(max_length=200)] | None = None
    starts_at: str
    ends_at: str
    capacity: Annotated[int, Field(ge=1, le=300)]
    price: Annotated[int, Field(ge=0, description="Minor currency units")]
    currency: Annotated[str, Field(pattern=r"^[A-Z]{3}$")]
    resale_cap: Annotated[int, Field(ge=0)]


class Event(EventInput):
    id: Slug
    status: Literal["draft", "minting", "minted", "finished"]
    max_transfers: Literal[3]
    mint_txid: Txid | None = None
