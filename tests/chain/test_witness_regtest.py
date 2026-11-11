"""CHAIN-02: Bitcoin Core accepts our witnesses for both ticket spending paths."""

from __future__ import annotations

from decimal import Decimal

import pytest
from campus_tickets_chain.psbt import SEQUENCE_RBF, OutPoint, Psbt, Tx, TxIn
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut
from campus_tickets_chain.witness import (
    COOPERATIVE,
    HOLDER_ONLY,
    add_partial_signature,
    cooperative_witness,
    extract_transaction,
    finalize_ticket_input,
    holder_only_witness,
)
from ecdsa import SECP256k1, SigningKey
from ecdsa.util import sigencode_der_canonize

pytestmark = pytest.mark.regtest

TICKET_BTC = Decimal("0.00001000")
VALUE = 1000
FEE = 300


def pub(key: SigningKey) -> bytes:
    return key.get_verifying_key().to_string("compressed")


def sign(key: SigningKey, digest: bytes) -> bytes:
    return key.sign_digest_deterministic(digest, sigencode=sigencode_der_canonize) + b"\x01"


@pytest.fixture
def keys():
    return SigningKey.generate(SECP256k1), SigningKey.generate(SECP256k1)


def mine(node, blocks: int = 1) -> None:
    node.call("generatetoaddress", blocks, node.call("getnewaddress", wallet="miner"))


def fund(node, script: TicketScript) -> OutPoint:
    """Pay 1000 sat to the ticket script and confirm it."""
    txid = node.call("sendtoaddress", script.address("regtest"), str(TICKET_BTC), wallet="miner")
    mine(node)
    tx = node.call("getrawtransaction", txid, True)
    (vout,) = [o["n"] for o in tx["vout"] if o["scriptPubKey"]["hex"] == script.script_pubkey.hex()]
    return OutPoint(txid, vout)


def spend(node, outpoint: OutPoint, *, locktime: int = 0) -> Tx:
    address = node.call("getnewaddress", "", "bech32", wallet="miner")
    script_pubkey = bytes.fromhex(
        node.call("getaddressinfo", address, wallet="miner")["scriptPubKey"]
    )
    return Tx(
        2, (TxIn(outpoint, b"", SEQUENCE_RBF),), (TxOut(VALUE - FEE, script_pubkey),), locktime
    )


def signed(tx: Tx, stack: tuple[bytes, ...]) -> str:
    return Tx(tx.version, tx.inputs, tx.outputs, tx.locktime, (stack,)).serialize().hex()


def accept(node, raw: str) -> dict:
    (result,) = node.call("testmempoolaccept", [raw])
    return result


def test_cooperative_spend_is_accepted_and_mined(regtest, keys):
    holder, club = keys
    tip = regtest.call("getblockcount")
    script = TicketScript(pub(holder), pub(club), tip + 1000)  # far in the future
    tx = spend(regtest, fund(regtest, script))
    digest = ticket_sighash(tx, 0, script, VALUE)
    stack = cooperative_witness(
        script, holder_sig=sign(holder, digest), club_sig=sign(club, digest)
    )
    raw = signed(tx, stack)
    assert accept(regtest, raw)["allowed"], accept(regtest, raw)
    assert regtest.call("sendrawtransaction", raw) == tx.txid
    mine(regtest)
    decoded = regtest.call("getrawtransaction", tx.txid, True)
    assert decoded["confirmations"] == 1
    assert decoded["vin"][0]["txinwitness"] == [item.hex() for item in stack]


def test_cooperative_spend_needs_both_valid_signatures(regtest, keys):
    holder, club = keys
    script = TicketScript(pub(holder), pub(club), regtest.call("getblockcount") + 1000)
    tx = spend(regtest, fund(regtest, script))
    digest = ticket_sighash(tx, 0, script, VALUE)
    stranger = SigningKey.generate(SECP256k1)
    for holder_key, club_key in [(holder, stranger), (stranger, club), (club, holder)]:
        stack = cooperative_witness(
            script, holder_sig=sign(holder_key, digest), club_sig=sign(club_key, digest)
        )
        result = accept(regtest, signed(tx, stack))
        assert not result["allowed"]
        assert "script-verify-flag-failed" in result["reject-reason"]
    # A signature over another value (a wrong digest) fails too.
    wrong = ticket_sighash(tx, 0, script, VALUE + 1)
    stack = cooperative_witness(script, holder_sig=sign(holder, wrong), club_sig=sign(club, wrong))
    assert not accept(regtest, signed(tx, stack))["allowed"]


def test_holder_only_spend_after_the_lock_height(regtest, keys):
    holder, club = keys
    lock = regtest.call("getblockcount") + 5
    script = TicketScript(pub(holder), pub(club), lock)
    outpoint = fund(regtest, script)  # tip is now lock - 4
    tx = spend(regtest, outpoint, locktime=lock)
    stack = holder_only_witness(
        script, holder_sig=sign(holder, ticket_sighash(tx, 0, script, VALUE))
    )
    raw = signed(tx, stack)
    early = accept(regtest, raw)
    assert not early["allowed"] and early["reject-reason"] == "non-final"
    mine(
        regtest, lock - regtest.call("getblockcount")
    )  # tip == lock: the tx can be in block lock+1
    assert accept(regtest, raw)["allowed"]
    assert regtest.call("sendrawtransaction", raw) == tx.txid
    mine(regtest)
    assert regtest.call("getrawtransaction", tx.txid, True)["confirmations"] == 1


def test_club_alone_cannot_take_the_holder_only_path(regtest, keys):
    holder, club = keys
    lock = regtest.call("getblockcount") + 2
    script = TicketScript(pub(holder), pub(club), lock)
    outpoint = fund(regtest, script)
    mine(regtest, 3)
    tx = spend(regtest, outpoint, locktime=lock)
    stack = holder_only_witness(script, holder_sig=sign(club, ticket_sighash(tx, 0, script, VALUE)))
    result = accept(regtest, signed(tx, stack))
    assert not result["allowed"]
    assert "script-verify-flag-failed" in result["reject-reason"]


@pytest.mark.parametrize("path", [COOPERATIVE, HOLDER_ONLY])
def test_psbt_finalize_produces_a_relayable_transaction(regtest, keys, path):
    holder, club = keys
    lock = regtest.call("getblockcount") + 2
    script = TicketScript(pub(holder), pub(club), lock)
    outpoint = fund(regtest, script)
    mine(regtest, 2)
    tx = spend(regtest, outpoint, locktime=lock)
    psbt = Psbt(tx)
    psbt.set_witness_utxo(0, TxOut(VALUE, script.script_pubkey))
    psbt.set_input_witness_script(0, script.witness_script)
    # Core reads our PSBT and sees the ticket input as P2WSH with our script.
    decoded = regtest.call("decodepsbt", psbt.to_base64())
    assert decoded["inputs"][0]["witness_script"]["hex"] == script.witness_script.hex()
    digest = ticket_sighash(tx, 0, script, VALUE)
    add_partial_signature(psbt, 0, script.holder_pubkey, sign(holder, digest))
    if path == COOPERATIVE:
        add_partial_signature(psbt, 0, script.club_pubkey, sign(club, digest))
    finalize_ticket_input(psbt, 0, script, path)
    # Core agrees the PSBT is complete and extracts the same transaction.
    finalized = regtest.call("finalizepsbt", psbt.to_base64())
    assert finalized["complete"]
    raw = extract_transaction(psbt).serialize().hex()
    assert finalized["hex"] == raw
    assert accept(regtest, raw)["allowed"]
