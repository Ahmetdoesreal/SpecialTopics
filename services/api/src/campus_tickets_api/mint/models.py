"""Response model for MintJob (contracts/openapi.yaml#/components/schemas/MintJob)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

TXID_PATTERN = r"^[0-9a-f]{64}$"


class MintJob(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    status: Literal["pending", "broadcast", "confirmed", "failed"]
    ticket_count: int = Field(ge=0)
    txid: str | None = Field(default=None, pattern=TXID_PATTERN)
