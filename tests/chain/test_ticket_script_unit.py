"""CHAIN-01: script primitives, bech32 and the ticket script, without a node."""

from __future__ import annotations

import dataclasses
import hashlib
import json
from pathlib import Path

import pytest
from campus_tickets_chain import (
    DEFAULT_CLTV_DELTA_BLOCKS,
    TicketScript,
    decode_segwit_v0,
    encode_segwit_v0,
    lock_height_for,
)
from campus_tickets_chain.script import (
    check_compressed_pubkey,
    disassemble,
    push_data,
    push_int,
    script_num,
)

REPO = Path(__file__).resolve().parents[2]
HOLDER = "026beb4eeb8f7970c994d162928894fc9d7a42deeab0e2879dbbd5393b559a3cf1"  # gate-v1 vector key
CLUB = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"  # generator point G
P = 2**256 - 2**32 - 977


@pytest.mark.parametrize(
    ("value", "encoded"),
    [
        (0, ""),
        (1, "01"),
        (127, "7f"),
        (128, "8000"),
        (255, "ff00"),
        (256, "0001"),
        (1288, "0805"),
        (32767, "ff7f"),
        (32768, "008000"),
        (499_999_999, "ff64cd1d"),
        (-1, "81"),
        (-128, "8080"),
    ],
)
def test_script_num_matches_core_encoding(value, encoded):
    assert script_num(value).hex() == encoded


@pytest.mark.parametrize(
    ("value", "encoded"),
    [(0, "00"), (1, "51"), (16, "60"), (-1, "4f"), (17, "0111"), (1288, "020805")],
)
def test_push_int_is_minimal(value, encoded):
    assert push_int(value).hex() == encoded


@pytest.mark.parametrize(
    ("size", "prefix"),
    [(33, "21"), (75, "4b"), (76, "4c4c"), (255, "4cff"), (256, "4d0001")],
)
def test_push_data_uses_the_smallest_opcode(size, prefix):
    assert push_data(b"\x77" * size).hex().startswith(prefix)


def test_push_data_minimal_small_values():
    assert push_data(b"").hex() == "00"
    assert push_data(b"\x05").hex() == "55"
    assert push_data(b"\x81").hex() == "4f"
    assert push_data(b"\x11").hex() == "0111"


def _off_curve_x() -> int:
    x = 1
    while True:
        rhs = (pow(x, 3, P) + 7) % P
        if pow(rhs, (P - 1) // 2, P) != 1:
            return x
        x += 1


@pytest.mark.parametrize(
    "pubkey",
    [
        bytes.fromhex("04" + CLUB[2:]),  # uncompressed prefix
        bytes.fromhex(CLUB)[:-1],  # 32 bytes
        b"\x02" + (P).to_bytes(32, "big"),  # x not a field element
        b"\x02" + _off_curve_x().to_bytes(32, "big"),  # not on the curve
        "02" + "00" * 32,  # not bytes
    ],
    ids=["uncompressed", "short", "x>=p", "off-curve", "str"],
)
def test_invalid_public_keys_are_rejected(pubkey):
    with pytest.raises(ValueError):
        check_compressed_pubkey(pubkey)


def test_valid_public_keys_pass():
    for key in (HOLDER, CLUB, "03" + CLUB[2:]):
        assert check_compressed_pubkey(bytes.fromhex(key)) == bytes.fromhex(key)


# BIP173 reference vector (testnet hrp "tb", shared by signet).
BIP173_TB_P2WSH = "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7"
BIP173_TB_PROGRAM = "1863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262"


def test_bech32_matches_bip173_vector():
    program = bytes.fromhex(BIP173_TB_PROGRAM)
    assert encode_segwit_v0("signet", program) == BIP173_TB_P2WSH
    assert decode_segwit_v0("signet", BIP173_TB_P2WSH) == program
    assert decode_segwit_v0("signet", BIP173_TB_P2WSH.upper()) == program


@pytest.mark.parametrize(
    "address",
    [
        BIP173_TB_P2WSH[:-1] + "8",  # bad checksum
        "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sL5k7",  # mixed case
        "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",  # mainnet hrp
        "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5kb",  # bad char 'b'
    ],
)
def test_bech32_rejects_invalid_addresses(address):
    with pytest.raises(ValueError):
        decode_segwit_v0("signet", address)


def test_mainnet_and_unknown_networks_are_refused():
    program = bytes(32)
    for network in ("mainnet", "main", "testnet", "bc"):
        with pytest.raises(ValueError, match="unsupported network"):
            encode_segwit_v0(network, program)
    with pytest.raises(ValueError):
        encode_segwit_v0("regtest", bytes(31))


def ticket(lock_height=1288):
    return TicketScript.from_hex(HOLDER, CLUB, lock_height)


def test_witness_script_bytes_are_exact():
    assert (
        ticket().witness_script.hex()
        == (
            "63"  # OP_IF
            "21" + HOLDER + "ad"  # <holder> OP_CHECKSIGVERIFY
            "21" + CLUB + "ac"  # <club> OP_CHECKSIG
            "67"  # OP_ELSE
            "020805" + "b175"  # <1288> OP_CHECKLOCKTIMEVERIFY OP_DROP
            "21" + HOLDER + "ac"  # <holder> OP_CHECKSIG
            "68"  # OP_ENDIF
        )
    )


def test_asm_matches_core_style():
    assert ticket().asm() == (
        f"OP_IF {HOLDER} OP_CHECKSIGVERIFY {CLUB} OP_CHECKSIG OP_ELSE "
        f"1288 OP_CHECKLOCKTIMEVERIFY OP_DROP {HOLDER} OP_CHECKSIG OP_ENDIF"
    )


def test_p2wsh_program_script_pubkey_and_addresses():
    t = ticket()
    assert t.witness_program == hashlib.sha256(t.witness_script).digest()
    assert t.script_pubkey == b"\x00\x20" + t.witness_program
    assert t.address("regtest").startswith("bcrt1q")
    assert t.address("signet").startswith("tb1q")
    assert decode_segwit_v0("regtest", t.address("regtest")) == t.witness_program


@pytest.mark.parametrize(
    ("height", "push"), [(1, "51"), (16, "60"), (17, "0111"), (499_999_999, "04ff64cd1d")]
)
def test_lock_height_push_is_minimal(height, push):
    assert f"67{push}b175" in ticket(height).witness_script.hex()


def test_different_lock_heights_give_different_outputs():
    assert ticket(1288).script_pubkey != ticket(1289).script_pubkey


@pytest.mark.parametrize("height", [0, -1, 500_000_000, True, 1.5, "1288"])
def test_lock_height_must_be_a_block_height(height):
    with pytest.raises(ValueError):
        ticket(height)


def test_holder_and_club_must_differ():
    with pytest.raises(ValueError, match="must differ"):
        TicketScript.from_hex(HOLDER, HOLDER, 1288)


def test_ticket_script_is_immutable():
    with pytest.raises(dataclasses.FrozenInstanceError):
        ticket().lock_height = 1


def test_lock_height_default_matches_contract():
    params = json.loads((REPO / "contracts/bitcoin-params.json").read_text())
    assert params["cltv"]["default_delta_blocks"] == DEFAULT_CLTV_DELTA_BLOCKS == 288
    assert lock_height_for(1000) == 1288
    assert lock_height_for(1000, delta_blocks=6) == 1006


@pytest.mark.parametrize(("end", "delta"), [(-1, 288), (1000, 0), (499_999_800, 288)])
def test_lock_height_for_rejects_bad_inputs(end, delta):
    with pytest.raises(ValueError):
        lock_height_for(end, delta)


def test_disassemble_rejects_unknown_opcodes():
    with pytest.raises(ValueError, match="unsupported opcode"):
        disassemble(b"\xff")
