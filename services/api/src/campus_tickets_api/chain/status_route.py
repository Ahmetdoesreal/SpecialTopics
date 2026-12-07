"""GET /chain/status: what the API's own node sees of the network (API-15).

The organizer panel shows it next to everything it sends to the chain: which
node the API uses, the network, the tip, how many peers the node has, the
mempool size and the last few blocks (the block strip). API-16 adds each peer
with the last block it has synced with the node, so the panel can show whether
the network agrees on the tip. API-17 adds every branch tip the node knows
(``getchaintips``): one active tip normally, more when the network forked. It
is public chain data, so the route needs no token. When the node does not
answer, the answer is a 502 problem with code ``chain_error``, as for every
other chain failure.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Request

from campus_tickets_api.chain.client import ChainError
from campus_tickets_api.problems import ProblemError

router = APIRouter(tags=["chain"])
PROBLEM = {"content": {"application/problem+json": {}}}


@router.get(
    "/chain/status",
    operation_id="getChainStatus",
    summary="Network, tip, peers, mempool and recent blocks of the API's node",
    responses={502: PROBLEM},
)
def chain_status(request: Request) -> dict[str, Any]:
    try:
        status = request.app.state.chain.network_status()
    except ChainError as exc:
        raise ProblemError(502, "chain_error", "Chain operation failed", detail=str(exc)) from exc
    body = asdict(status)
    body["blocks"] = list(body["blocks"])
    body["peer_tips"] = list(body["peer_tips"])
    body["chain_tips"] = list(body["chain_tips"])
    return body
