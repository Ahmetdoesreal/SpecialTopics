"""DATA-12: smoke tests against the running docker compose stack.

    docker compose -f docker/docker-compose.yml up -d --build --wait
    CAMPUS_TICKETS_STACK=1 uv run pytest -m stack tests/data/test_stack.py

Skipped unless CAMPUS_TICKETS_STACK=1; CI runs them in the "stack" job.
"""

from __future__ import annotations

import json
import os
import time
import urllib.parse
import urllib.request
import uuid
from datetime import UTC, datetime

import pytest
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_data import (
    CheckInLog,
    ProvenanceLog,
    TicketReport,
    TicketStore,
    ticket_counts_query,
)
from campus_tickets_model.iri import event_iri
from pyoxigraph import RdfFormat
from rdflib import URIRef

pytestmark = [
    pytest.mark.stack,
    pytest.mark.skipif(
        os.environ.get("CAMPUS_TICKETS_STACK") != "1",
        reason="needs the docker compose stack (set CAMPUS_TICKETS_STACK=1)",
    ),
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
]

API = os.environ.get("CAMPUS_TICKETS_API", "http://127.0.0.1:8000")
OXIGRAPH = os.environ.get("CAMPUS_TICKETS_OXIGRAPH", "http://127.0.0.1:7878")
BITCOIN = os.environ.get("CAMPUS_TICKETS_BITCOIN", "http://127.0.0.1:18443")
# Organizer token the compose stack accepts by default (API-13).
ORGANIZER_TOKEN = os.environ.get("CAMPUS_TICKETS_ORGANIZER_TOKEN", "stack-organizer-token")
ORG = URIRef("https://campus-tickets.example/org/music-club")


def http(
    method, url, body=None, content_type="application/json", accept="application/json", token=None
):
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
    headers = {"Accept": accept, "Content-Type": content_type}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(request, timeout=10) as response:
        raw = response.read()
        return response.status, (json.loads(raw) if raw else None)


def test_api_creates_and_mints_an_event():
    name = f"Stack {uuid.uuid4().hex[:8]}"
    status, event = http(
        "POST",
        f"{API}/events",
        {
            "name": name,
            "starts_at": "2027-05-14T15:00:00Z",
            "ends_at": "2027-05-14T20:00:00Z",
            "capacity": 3,
            "price": 10000,
            "currency": "TRY",
            "resale_cap": 8000,
        },
        token=ORGANIZER_TOKEN,
    )
    assert status == 201 and event["status"] == "draft"
    status, job = http("POST", f"{API}/events/{event['id']}/mint", token=ORGANIZER_TOKEN)
    assert status == 202 and job["ticket_count"] == 3
    deadline = time.monotonic() + 20
    while http("GET", f"{API}/events/{event['id']}")[1]["status"] != "minted":
        assert time.monotonic() < deadline, "mint did not finish"
        time.sleep(0.2)
    query = urllib.parse.urlencode({"event_id": event["id"]})
    _, tickets = http("GET", f"{API}/tickets?{query}")
    assert [t["status"] for t in tickets] == ["unassigned"] * 3


def test_report_query_runs_on_the_oxigraph_server():
    """Provenance written with services/data, loaded into the server, counted there."""
    event = event_iri(f"stack-{uuid.uuid4().hex[:12]}")
    mint = uuid.uuid4().hex * 2  # a fresh 64-hex txid per run: the volume persists
    store = TicketStore()
    log = ProvenanceLog(store)
    log.record_mint(mint, range(4), organizer=ORG, event=event)
    assign = uuid.uuid4().hex * 2
    log.record_move(
        "assignment",
        assign,
        mint_outpoint=f"{mint}:0",
        spent=f"{mint}:0",
        vout=0,
        holder_pubkey="02" + "11" * 32,
    )
    CheckInLog(store, log).record(f"{mint}:0", gate_id="stack", at=datetime.now(UTC))
    expected = TicketReport(store).counts_for(event)
    assert (expected.minted, expected.transferred, expected.used) == (4, 0, 1)

    quads = store.oxigraph.dump(format=RdfFormat.N_QUADS)
    status, _ = http("POST", f"{OXIGRAPH}/store", quads, content_type="application/n-quads")
    assert status in (200, 201, 204)

    form = urllib.parse.urlencode({"query": ticket_counts_query(event)}).encode()
    _, result = http(
        "POST",
        f"{OXIGRAPH}/query",
        form,
        content_type="application/x-www-form-urlencoded",
        accept="application/sparql-results+json",
    )
    (row,) = result["results"]["bindings"]
    assert row["event"]["value"] == str(event)
    counts = {key: int(row[key]["value"]) for key in ("minted", "transferred", "used")}
    assert counts == {"minted": 4, "transferred": 0, "used": 1}


def test_bitcoind_is_regtest():
    rpc = BitcoinRpc(
        BITCOIN,
        user=os.environ.get("BITCOIN_RPC_USER", "regtest"),
        password=os.environ.get("BITCOIN_RPC_PASSWORD", "regtest"),
    )
    assert rpc.call("getblockchaininfo")["chain"] == "regtest"
