"""CHAIN-04: mint building blocks without a node."""

from __future__ import annotations

import hashlib
import json
from decimal import Decimal
from pathlib import Path

import pytest
from campus_tickets_chain import TicketScript
from campus_tickets_chain.mint import MAX_TICKETS_PER_MINT, btc_to_sat, plan_mint
from campus_tickets_chain.rpc import BitcoinRpc, _json_default
from campus_tickets_chain.tx import (
    TICKET_OUTPUT_VALUE_SAT,
    TxOut,
    _ripemd160_pure,
    check_not_dust,
    dust_limit,
    hash160,
    p2wpkh_script,
    serialize_unsigned,
    varint,
    witness_program,
)

PARAMS = json.loads(
    (Path(__file__).resolve().parents[2] / "contracts" / "bitcoin-params.json").read_text()
)
# BIP84 vector: m/84'/0'/0'/0/0 of "abandon ... about" (TEST ONLY).
BIP84_PUBKEY = "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c"
BIP84_PROGRAM = "c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2"
OTHER_PUBKEY = "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319"
P2WSH = TicketScript.from_hex(BIP84_PUBKEY, OTHER_PUBKEY, 1288).script_pubkey


def test_constants_match_the_contract():
    assert TICKET_OUTPUT_VALUE_SAT == PARAMS["ticket_output_value_sat"]
    assert MAX_TICKETS_PER_MINT == 300
    assert PARAMS["mint_output_type"] == "p2wpkh"


def test_p2wpkh_matches_bip84_vector():
    assert p2wpkh_script(bytes.fromhex(BIP84_PUBKEY)).hex() == "0014" + BIP84_PROGRAM
    assert hash160(bytes.fromhex(BIP84_PUBKEY)).hex() == BIP84_PROGRAM


def test_p2wpkh_rejects_uncompressed_keys():
    with pytest.raises(ValueError):
        p2wpkh_script(b"\x04" + b"\x11" * 64)


@pytest.mark.parametrize(
    "message", [b"", b"a", b"abc", b"message digest", b"a" * 55, b"a" * 56, b"a" * 64, b"a" * 1000]
)
def test_ripemd160_fallback_matches_hashlib(message):
    try:
        expected = hashlib.new("ripemd160", message).digest()
    except ValueError:
        pytest.skip("hashlib has no ripemd160 here")
    assert _ripemd160_pure(message) == expected


def test_ripemd160_fallback_known_vector():
    assert _ripemd160_pure(b"abc").hex() == "8eb208f7e05d987a9b044a8e98c6b087f15a0bfc"


@pytest.mark.parametrize(
    ("kind", "script"),
    [("p2wpkh", p2wpkh_script(bytes.fromhex(BIP84_PUBKEY))), ("p2wsh", P2WSH)],
)
def test_dust_limits_match_the_contract(kind, script):
    limit = PARAMS["dust_limit_sat"][kind]
    assert dust_limit(script) == limit
    assert check_not_dust(TxOut(limit, script)).value == limit
    with pytest.raises(ValueError, match="dust"):
        check_not_dust(TxOut(limit - 1, script))
    assert TICKET_OUTPUT_VALUE_SAT > limit


def test_legacy_dust_limit():
    p2pkh = b"\x76\xa9\x14" + b"\x00" * 20 + b"\x88\xac"
    assert witness_program(p2pkh) is None
    assert dust_limit(p2pkh) == 546


@pytest.mark.parametrize(
    ("n", "encoded"),
    [
        (0, "00"),
        (252, "fc"),
        (253, "fdfd00"),
        (0xFFFF, "fdffff"),
        (0x10000, "fe00000100"),
        (2**32, "ff0000000001000000"),
    ],
)
def test_varint(n, encoded):
    assert varint(n).hex() == encoded


def test_unsigned_serialization_layout():
    out = TxOut(1000, p2wpkh_script(bytes.fromhex(BIP84_PUBKEY)))
    raw = serialize_unsigned([out, out])
    assert raw.hex() == (
        "020000000002" + ("e803000000000000160014" + BIP84_PROGRAM) * 2 + "00000000"
    )
    with pytest.raises(ValueError):
        serialize_unsigned([])


@pytest.mark.parametrize("value", [-1, 21_000_000 * 10**8 + 1])
def test_txout_value_range(value):
    with pytest.raises(ValueError):
        TxOut(value, b"")


def test_txout_value_type():
    with pytest.raises(TypeError):
        TxOut(True, b"")


def test_plan_mint():
    plan = plan_mint(BIP84_PUBKEY.upper(), 300)
    assert plan.club_pubkey == BIP84_PUBKEY
    assert len(plan.outputs) == 300
    assert {o.value for o in plan.outputs} == {1000}
    raw = bytes.fromhex(plan.unsigned_hex())
    assert raw[5:8] == b"\xfd\x2c\x01"  # 300 outputs


@pytest.mark.parametrize(
    ("args", "error"),
    [
        ((BIP84_PUBKEY, 0), ValueError),
        ((BIP84_PUBKEY, 301), ValueError),
        ((BIP84_PUBKEY, True), TypeError),
        ((BIP84_PUBKEY, 1, 293), ValueError),
        (("04" + "11" * 64, 1), ValueError),
        (("zz", 1), ValueError),
    ],
)
def test_plan_mint_rejects(args, error):
    with pytest.raises(error):
        plan_mint(*args)


@pytest.mark.parametrize(
    ("btc", "sat"),
    [(Decimal("0.00001"), 1000), (Decimal("1E-5"), 1000), ("0.00018824", 18824), (0, 0)],
)
def test_btc_to_sat(btc, sat):
    assert btc_to_sat(btc) == sat


def test_btc_to_sat_rejects_fractions():
    with pytest.raises(ValueError):
        btc_to_sat("0.000000001")


def test_rpc_json_and_credentials(tmp_path):
    assert _json_default(Decimal("2")) == 2.0
    assert _json_default(Decimal("2.5")) == "2.5"
    cookie = tmp_path / ".cookie"
    cookie.write_text("__cookie__:secret\n")
    rpc = BitcoinRpc("http://127.0.0.1:1/", cookie_file=cookie, wallet="club")
    assert rpc.url == "http://127.0.0.1:1/wallet/club"
    assert rpc.for_wallet("other").url == "http://127.0.0.1:1/wallet/other"
    with pytest.raises(ValueError, match="credentials"):
        BitcoinRpc("http://127.0.0.1:1")
