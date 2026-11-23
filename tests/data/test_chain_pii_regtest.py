"""DATA-13: nothing personal ever reaches the chain.

The whole ticket life runs through the real API against a regtest node:
mint, assignment, a resale with the holder's signature and the club's
co-signature, a lost-ticket reissue and the holder's own souvenir spend after
the CLTV lock. The event carries obviously personal text (a person's name, an
address, a phone number). Afterwards every transaction in every new block is
read back from the node and must hold only:

- outputs that are P2WPKH (club, souvenir), P2WSH (ticket scripts) or P2TR
  (the club wallet's change), never OP_RETURN or any other data carrier;
- empty scriptSigs, and witness items that are signatures (ECDSA or Schnorr),
  compressed keys, the branch selector, or a ticket witness script;
- none of the event's text, in any encoding, anywhere in the raw bytes.

The data that does name people (event fields) stays in the store (services/data).
"""

from __future__ import annotations

import re
import sys
import unicodedata
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from campus_tickets_api import create_app
from campus_tickets_api.auth import TokenRegistry, hash_token
from campus_tickets_api.chain import BitcoindChain
from campus_tickets_chain.psbt import OutPoint, Psbt, Tx, TxIn
from campus_tickets_chain.rpc import BitcoinRpc
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut, p2wpkh_script
from campus_tickets_chain.witness import add_partial_signature
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "chain"))
from spending import new_key, pub, sign  # noqa: E402

pytestmark = [
    pytest.mark.regtest,
    pytest.mark.filterwarnings("ignore:ConjunctiveGraph is deprecated:DeprecationWarning:rdflib"),
]

TOKEN = "data-13-organizer"
ORGANIZER = {"Authorization": f"Bearer {TOKEN}"}
PERSONAL = {
    "name": "Ayşe Yılmaz Mezuniyet Partisi",
    "venue": "Moda Cad. No:12 Kadıköy 0532 123 45 67",
}
EVENT = {
    "starts_at": "2027-05-14T15:00:00Z",
    "ends_at": "2027-05-14T20:00:00Z",
    "capacity": 3,
    "price": 25000,
    "currency": "TRY",
    "resale_cap": 20000,
}
OUTPUT_KINDS = {"witness_v0_keyhash", "witness_v0_scripthash", "witness_v1_taproot"}
TURKISH = str.maketrans("çğıİöşüÇĞÖŞÜ", "cgiIosuCGOSU")
TICKET_SCRIPT = re.compile(
    r"^63 21 0[23][0-9a-f]{64} ad 21 0[23][0-9a-f]{64} ac 67 0[1-5][0-9a-f]{2,10} b1 75 "
    r"21 0[23][0-9a-f]{64} ac 68$".replace(" ", "")
)


class Clock:
    def __init__(self, start: datetime) -> None:
        self.now = start.timestamp()

    def __call__(self) -> float:
        return self.now


def needles() -> set[bytes]:
    """Every way the event's personal text could be written into a transaction."""
    found: set[bytes] = set()
    for text in PERSONAL.values():
        folded = unicodedata.normalize("NFKD", text.translate(TURKISH))
        folded = folded.encode("ascii", "ignore").decode()
        for variant in {text, text.lower(), text.upper(), folded, folded.lower()}:
            for word in re.split(r"[\s.,:]+", variant):
                if len(word) >= 4:
                    found.add(word.encode("utf-8"))
                    found.add(word.encode("utf-16-le"))
        found.add(text.encode("utf-8"))
        found.update(run.encode() for run in re.findall(r"\d{4,}", text.replace(" ", "")))
    return {n for n in found if len(n) >= 4}


def witness_item_ok(item: bytes) -> bool:
    if item in (b"", b"\x01"):
        return True
    if len(item) == 33 and item[0] in (2, 3):
        return True
    if 9 <= len(item) <= 73 and item[0] == 0x30 and item[-1] == 0x01:  # DER + SIGHASH_ALL
        return True
    if len(item) in (64, 65):  # Schnorr key-path spend of the club's P2TR change
        return True
    return bool(TICKET_SCRIPT.match(item.hex()))


def problems(tx: dict) -> list[str]:
    """What is wrong with one decoded transaction (getblock verbosity 2)."""
    found = []
    raw = bytes.fromhex(tx["hex"])
    found += [f"personal text {n!r}" for n in sorted(needles()) if n in raw]
    for out in tx["vout"]:
        if out["scriptPubKey"]["type"] not in OUTPUT_KINDS:
            found.append(f"output type {out['scriptPubKey']['type']}")
    for vin in tx["vin"]:
        if vin.get("scriptSig", {}).get("hex", ""):
            found.append("scriptSig is not empty")
        found += [
            f"witness item {item}"
            for item in vin.get("txinwitness", [])
            if not witness_item_ok(bytes.fromhex(item))
        ]
    return found


def test_no_personal_data_on_chain(regtest):
    url = f"http://127.0.0.1:{regtest.rpc_port}"

    def rpc(wallet=None):
        return BitcoinRpc(url, user=regtest.user, password=regtest.password, wallet=wallet)

    node, miner = rpc(), rpc("miner")
    regtest.call("createwallet", "pii-club")
    club = rpc("pii-club")
    club_pubkey = club.call("getaddressinfo", club.call("getnewaddress", "", "bech32"))["pubkey"]

    def mine(blocks=1, _seconds=None):
        miner.call("generatetoaddress", blocks, miner.call("getnewaddress"))

    first_block = node.call("getblockcount") + 1
    miner.call("sendtoaddress", club.call("getnewaddress"), 1)
    mine()

    clock = Clock(datetime(2027, 5, 14, 10, tzinfo=UTC))  # five hours before the doors open
    tokens = TokenRegistry.parse(f"organizer:pii:{hash_token(TOKEN)}")
    chain = BitcoindChain(club, club_pubkey, sleep=lambda s: mine(), poll_interval_s=0)
    api = TestClient(create_app(chain=chain, clock=clock, tokens=tokens))
    event = api.post("/events", json={**EVENT, **PERSONAL}, headers=ORGANIZER)
    assert event.status_code == 201, event.text
    event_id = event.json()["id"]
    key = {**ORGANIZER, "Idempotency-Key": "pii-1"}
    api.post(f"/events/{event_id}/mint", headers=key)
    assert api.post(f"/events/{event_id}/mint", headers=key).json()["status"] == "confirmed"
    ids = [t["id"] for t in api.get("/tickets", params={"event_id": event_id}).json()]

    alice, bob, carol = new_key(), new_key(), new_key()

    # Assignment, then a resale: Alice signs, the club co-signs and broadcasts.
    assigned = api.post(
        f"/tickets/{ids[0]}/assign", json={"holder_pubkey": pub(alice).hex()}, headers=ORGANIZER
    )
    assert assigned.status_code == 200, assigned.text
    mine()
    clock.now += timedelta(hours=2).total_seconds()  # not a rapid resale (API-08 flag)
    transfer = api.post(
        f"/tickets/{ids[0]}/transfers", json={"to_pubkey": pub(bob).hex(), "price": 10000}
    ).json()
    ticket = api.get(f"/tickets/{ids[0]}").json()
    script = TicketScript.from_hex(pub(alice).hex(), club_pubkey, ticket["lock_height"])
    psbt = Psbt.from_base64(transfer["psbt"])
    index = psbt.input_index(ticket["outpoint"])
    add_partial_signature(
        psbt, index, script.holder_pubkey, sign(alice, ticket_sighash(psbt.tx, index, script, 1000))
    )
    done = api.post(f"/transfers/{transfer['id']}/psbt", json={"psbt": psbt.to_base64()})
    assert done.status_code == 200, done.text
    mine()

    # A lost ticket: Carol's is voided and a replacement minted.
    api.post(
        f"/tickets/{ids[1]}/assign", json={"holder_pubkey": pub(carol).hex()}, headers=ORGANIZER
    )
    mine()
    assert api.post(f"/tickets/{ids[1]}/reissue", headers=ORGANIZER).status_code == 200
    mine()

    # After the CLTV lock Bob takes the souvenir alone.
    clock.now += timedelta(days=2).total_seconds()
    moved = api.get(f"/tickets/{ids[0]}").json()
    status = api.get(f"/tickets/{ids[0]}/souvenir").json()
    mine(status["blocks_left"])
    tip = node.call("getblockcount")
    bob_script = TicketScript.from_hex(pub(bob).hex(), club_pubkey, moved["lock_height"])
    txid, _, vout = moved["outpoint"].partition(":")
    unsigned = Tx(
        2,
        (TxIn(OutPoint(txid, int(vout)), b"", 0xFFFFFFFD),),
        (TxOut(700, p2wpkh_script(pub(bob))),),
        tip,
    )
    sig = sign(bob, ticket_sighash(unsigned, 0, bob_script, 1000))
    signed = Tx(2, unsigned.inputs, unsigned.outputs, tip, ((sig, b"", bob_script.witness_script),))
    released = api.post(f"/tickets/{ids[0]}/souvenir", json={"tx_hex": signed.serialize().hex()})
    assert released.status_code == 200, released.text
    mine()

    # Read back every transaction of every block since the test began.
    checked = 0
    kinds = set()
    for height in range(first_block, node.call("getblockcount") + 1):
        block = node.call("getblock", node.call("getblockhash", height), 2)
        for tx in block["tx"][1:]:  # the coinbase is the miner's, not ours
            assert problems(tx) == [], tx["txid"]
            kinds.update(out["scriptPubKey"]["type"] for out in tx["vout"])
            checked += 1
    # funding, mint, 2 assignments, transfer, reissue, souvenir
    assert checked >= 7
    assert {"witness_v0_keyhash", "witness_v0_scripthash"} <= kinds <= OUTPUT_KINDS
    assert released.json()["released_txid"] in {
        tx["txid"]
        for h in range(first_block, node.call("getblockcount") + 1)
        for tx in node.call("getblock", node.call("getblockhash", h), 2)["tx"]
    }


def test_needles_cover_the_folded_and_unicode_forms():
    found = needles()
    assert b"Yilmaz" in found and "Yılmaz".encode() in found
    assert b"Kadikoy" in found and "Kadıköy".encode("utf-16-le") in found
    assert b"05321234567" in found


def test_ticket_script_pattern_matches_real_scripts_only():
    script = TicketScript.from_hex(pub(new_key()).hex(), pub(new_key()).hex(), 200_288)
    assert witness_item_ok(script.witness_script)
    assert not witness_item_ok(b"Ayse Yilmaz")
    assert not witness_item_ok(script.witness_script + b"\x00")


def test_problems_are_found():
    name = PERSONAL["name"].encode()
    tx = {
        "hex": (b"\x02\x00" + name).hex(),
        "vout": [{"scriptPubKey": {"type": "nulldata"}}],
        "vin": [{"scriptSig": {"hex": "00"}, "txinwitness": [name.hex()]}],
    }
    found = problems(tx)
    assert any(p.startswith("personal text") for p in found)
    assert "output type nulldata" in found
    assert "scriptSig is not empty" in found
    assert f"witness item {name.hex()}" in found
