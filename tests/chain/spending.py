"""Shared regtest helpers for spending ticket outputs (CHAIN-03)."""

from __future__ import annotations

from decimal import Decimal

from campus_tickets_chain.psbt import SEQUENCE_RBF, OutPoint, Tx, TxIn
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut
from ecdsa import SECP256k1, SigningKey
from ecdsa.util import sigencode_der_canonize

TICKET_BTC = Decimal("0.00001000")
VALUE = 1000
FEE = 300


def new_key() -> SigningKey:
    return SigningKey.generate(SECP256k1)


def pub(key: SigningKey) -> bytes:
    return key.get_verifying_key().to_string("compressed")


def sign(key: SigningKey, digest: bytes) -> bytes:
    """Low-S DER signature + SIGHASH_ALL, as a wallet would produce it."""
    return key.sign_digest_deterministic(digest, sigencode=sigencode_der_canonize) + b"\x01"


def mine(node, blocks: int = 1) -> None:
    if blocks > 0:
        node.call("generatetoaddress", blocks, node.call("getnewaddress", wallet="miner"))


def mine_to(node, height: int) -> None:
    """Mine until the tip is exactly ``height``."""
    tip = node.call("getblockcount")
    assert tip <= height, f"tip {tip} is already past {height}"
    mine(node, height - tip)
    assert node.call("getblockcount") == height


def fund(node, script: TicketScript) -> OutPoint:
    """Pay 1000 sat to the ticket script and confirm it."""
    txid = node.call("sendtoaddress", script.address("regtest"), str(TICKET_BTC), wallet="miner")
    mine(node)
    tx = node.call("getrawtransaction", txid, True)
    (vout,) = [o["n"] for o in tx["vout"] if o["scriptPubKey"]["hex"] == script.script_pubkey.hex()]
    return OutPoint(txid, vout)


def spend(node, outpoint: OutPoint, *, locktime: int = 0, sequence: int = SEQUENCE_RBF) -> Tx:
    address = node.call("getnewaddress", "", "bech32", wallet="miner")
    script_pubkey = bytes.fromhex(
        node.call("getaddressinfo", address, wallet="miner")["scriptPubKey"]
    )
    return Tx(2, (TxIn(outpoint, b"", sequence),), (TxOut(VALUE - FEE, script_pubkey),), locktime)


def with_witness(tx: Tx, stack: tuple[bytes, ...]) -> str:
    return Tx(tx.version, tx.inputs, tx.outputs, tx.locktime, (stack,)).serialize().hex()


def accept(node, raw: str) -> dict:
    (result,) = node.call("testmempoolaccept", [raw])
    return result
