"""CHAIN-09: a transfer PSBT built in Python and signed by the wallet's bitcoinjs code.

``fixtures/bitcoinjs_transfer.json`` holds the unsigned PSBT (built here, the way
services/chain lays out a transfer) and the PSBT the wallet signed with
bitcoinjs-lib. Signatures are deterministic (RFC 6979), so the file can be
checked by both test suites and regenerated with:

    uv run python tests/chain/bitcoinjs_fixture.py

TEST ONLY keys; nothing here exists on any chain.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from campus_tickets_chain import TicketScript
from campus_tickets_chain.psbt import OutPoint, Psbt, Tx, TxIn
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.tx import TxOut, p2wpkh_script
from coincurve import PrivateKey

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIXTURE = HERE / "fixtures" / "bitcoinjs_transfer.json"
SIGNER = HERE / "bitcoinjs" / "sign_transfer.mjs"

HOLDER_SECRET = bytes.fromhex("11" * 32)  # TEST ONLY
CLUB_SECRET = bytes.fromhex("22" * 32)  # TEST ONLY
BUYER_SECRET = bytes.fromhex("33" * 32)  # TEST ONLY
TICKET_OUTPOINT = OutPoint("a1" * 32, 3)
FEE_OUTPOINT = OutPoint("b2" * 32, 0)
LOCK_HEIGHT = 210_288
TICKET_VALUE = 1000
FEE_VALUE = 50_000
FEE = 600


def pubkey(secret: bytes) -> str:
    return PrivateKey(secret).public_key.format(compressed=True).hex()


def scripts() -> tuple[TicketScript, TicketScript]:
    club = pubkey(CLUB_SECRET)
    current = TicketScript.from_hex(pubkey(HOLDER_SECRET), club, LOCK_HEIGHT)
    new = TicketScript.from_hex(pubkey(BUYER_SECRET), club, LOCK_HEIGHT)
    return current, new


def unsigned_psbt() -> Psbt:
    """Ticket input 0, club fee input 1; new ticket output 0, club change 1."""
    current, new = scripts()
    club_script = p2wpkh_script(bytes.fromhex(pubkey(CLUB_SECRET)))
    tx = Tx(
        2,
        (TxIn(TICKET_OUTPOINT), TxIn(FEE_OUTPOINT)),
        (
            TxOut(TICKET_VALUE, new.script_pubkey),
            TxOut(FEE_VALUE - FEE, club_script),
        ),
        0,
    )
    psbt = Psbt(tx)
    psbt.set_witness_utxo(0, TxOut(TICKET_VALUE, current.script_pubkey))
    psbt.set_input_witness_script(0, current.witness_script)
    psbt.set_witness_utxo(1, TxOut(FEE_VALUE, club_script))
    psbt.set_output_witness_script(0, new.witness_script)
    return psbt


def node() -> str | None:
    return shutil.which("node")


def sign_with_bitcoinjs(
    psbt_base64: str,
    *,
    to_pubkey: str,
    txid: str,
    outpoint: str | None = None,
    lock_height: int = LOCK_HEIGHT,
    secret: bytes = HOLDER_SECRET,
) -> subprocess.CompletedProcess:
    job = {
        "psbt": psbt_base64,
        "outpoint": outpoint or str(TICKET_OUTPOINT),
        "lock_height": lock_height,
        "to_pubkey": to_pubkey,
        "txid": txid,
        "private_key": secret.hex(),
    }
    return subprocess.run(
        [node(), str(SIGNER)],
        input=json.dumps(job),
        capture_output=True,
        text=True,
        cwd=ROOT,
        timeout=60,
        check=False,
    )


def build() -> dict:
    psbt = unsigned_psbt()
    current, _ = scripts()
    result = sign_with_bitcoinjs(
        psbt.to_base64(), to_pubkey=pubkey(BUYER_SECRET), txid=psbt.tx.txid
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr)
    return {
        "note": "CHAIN-09 bitcoinjs compatibility fixture; regenerate with "
        "uv run python tests/chain/bitcoinjs_fixture.py. TEST ONLY keys.",
        "holder_private_key": HOLDER_SECRET.hex(),
        "holder_pubkey": pubkey(HOLDER_SECRET),
        "club_pubkey": pubkey(CLUB_SECRET),
        "buyer_pubkey": pubkey(BUYER_SECRET),
        "ticket_outpoint": str(TICKET_OUTPOINT),
        "lock_height": LOCK_HEIGHT,
        "txid": psbt.tx.txid,
        "sighash": ticket_sighash(psbt.tx, 0, current, TICKET_VALUE).hex(),
        "unsigned_psbt": psbt.to_base64(),
        "signed_psbt": result.stdout.strip(),
    }


if __name__ == "__main__":
    FIXTURE.write_text(json.dumps(build(), indent=2) + "\n")
    print(f"wrote {FIXTURE}")
