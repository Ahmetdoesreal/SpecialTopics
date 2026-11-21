"""CHAIN-09: BIP174 conformance of the PSBT codec, and rejection of malformed PSBTs."""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest
from campus_tickets_chain.psbt import (
    PSBT_MAGIC,
    OutPoint,
    Psbt,
    PsbtError,
    Tx,
    TxIn,
    _var_bytes,
)
from campus_tickets_chain.tx import TxOut

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "bip174_vectors.json").read_text())
INVALID = [v for v in VECTORS["vectors"] if v["group"] == "invalid"]
VALID = [v for v in VECTORS["vectors"] if v["group"] == "valid"]
PUB = bytes.fromhex("02" + "11" * 32)


def test_the_fixture_has_every_bip174_vector():
    assert (len(INVALID), len(VALID)) == (20, 10)
    for vector in VECTORS["vectors"]:
        base64.b64decode(vector["base64"], validate=True)


@pytest.mark.parametrize("vector", INVALID, ids=lambda v: v["description"][:60])
def test_bip174_invalid_psbts_are_rejected(vector):
    with pytest.raises(PsbtError):
        Psbt.from_base64(vector["base64"])


@pytest.mark.parametrize("vector", VALID, ids=lambda v: v["description"][:60])
def test_bip174_valid_psbts_parse_and_round_trip(vector):
    parsed = Psbt.from_base64(vector["base64"])
    assert parsed.to_base64() == vector["base64"]  # unknown and known fields kept in order


# --- further malformed PSBTs, built around one valid PSBT -----------------------------------

PREV = Tx(2, (TxIn(OutPoint("cd" * 32, 0)),), (TxOut(5000, b"\x00\x14" + b"\x01" * 20),), 0)
TX = Tx(2, (TxIn(OutPoint(PREV.txid, 0)),), (TxOut(4000, b"\x00\x14" + b"\x02" * 20),), 0)


def encode(global_extra=(), input_map=(), output_map=(), tx=TX) -> str:
    def entries(pairs):
        return b"".join(_var_bytes(k) + _var_bytes(v) for k, v in pairs) + b"\x00"

    raw = (
        PSBT_MAGIC
        + entries([(b"\x00", tx.serialize(with_witness=bool(tx.witnesses))), *global_extra])
        + entries(input_map)
        + entries(output_map)
    )
    return base64.b64encode(raw).decode()


SIG = bytes.fromhex(
    "3044022019" + "1d" * 31 + "02200615" + "0b" * 30 + "01"  # shape only; not checked here
)


def test_the_base_psbt_is_valid():
    parsed = Psbt.from_base64(
        encode(
            [(b"\xfb", (0).to_bytes(4, "little"))],
            [
                (b"\x00", PREV.serialize()),
                (b"\x02" + PUB, SIG),
                (b"\x03", (1).to_bytes(4, "little")),
                (b"\x06" + PUB, b"\xaa\xbb\xcc\xdd" + (1).to_bytes(4, "little")),
                (b"\x08", b"\x01\x02\xab\xcd"),
            ],
            [(b"\x02" + PUB, b"\xaa\xbb\xcc\xdd")],
        )
    )
    assert parsed.inputs[0][b"\x02" + PUB] == SIG


@pytest.mark.parametrize(
    ("case", "psbt", "message"),
    [
        ("version 1", encode([(b"\xfb", (1).to_bytes(4, "little"))]), "version 0"),
        ("version too short", encode([(b"\xfb", b"\x00")]), "4 bytes"),
        ("v2 global field", encode([(b"\x02", (2).to_bytes(4, "little"))]), "PSBTv2"),
        ("short xpub key", encode([(b"\x01" + b"\x04" * 10, b"\x00" * 4)]), "78 bytes"),
        ("v2 input field", encode(input_map=[(b"\x0e", b"\x00" * 32)]), "PSBTv2"),
        ("v2 output field", encode(output_map=[(b"\x03", b"\x00" * 8)]), "PSBTv2"),
        (
            "non-witness UTXO of another tx",
            encode(input_map=[(b"\x00", TX.serialize())]),
            "not the spent transaction",
        ),
        ("broken witness UTXO", encode(input_map=[(b"\x01", b"\x00" * 5)]), "end of data"),
        ("empty partial signature", encode(input_map=[(b"\x02" + PUB, b"")]), "empty"),
        (
            "uncompressed key with compressed prefix",
            encode(input_map=[(b"\x02" + b"\x02" + b"\x11" * 64, SIG)]),
            "not a public key",
        ),
        ("sighash of 2 bytes", encode(input_map=[(b"\x03", b"\x01\x00")]), "4 bytes"),
        (
            "derivation path not 32-bit",
            encode(input_map=[(b"\x06" + PUB, b"\xaa\xbb\xcc\xdd\x01")]),
            "fingerprint",
        ),
        (
            "final witness with trailing bytes",
            encode(input_map=[(b"\x08", b"\x01\x01\xab\xcd")]),
            "trailing",
        ),
        (
            "unsigned tx with a witness",
            encode(tx=Tx(2, TX.inputs, TX.outputs, 0, ((b"\x01",),))),
            "legacy serialization",
        ),
    ],
)
def test_malformed_fields_are_rejected(case, psbt, message):
    with pytest.raises(PsbtError, match=message):
        Psbt.from_base64(psbt)


@pytest.mark.parametrize(
    "text",
    ["", "not base64!", base64.b64encode(b"psbt\xff").decode(), base64.b64encode(b"psbt").decode()],
)
def test_garbage_is_rejected(text):
    with pytest.raises(PsbtError):
        Psbt.from_base64(text)


def test_truncation_anywhere_is_rejected():
    raw = base64.b64decode(VALID[5]["base64"])
    for cut in range(len(PSBT_MAGIC), len(raw) - 1, 7):
        with pytest.raises(PsbtError):
            Psbt.from_bytes(raw[:cut])
