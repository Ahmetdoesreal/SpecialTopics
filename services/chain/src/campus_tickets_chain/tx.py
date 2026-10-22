"""Transaction building blocks (CHAIN-04): P2WPKH scripts, dust limits, serialization."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

from campus_tickets_chain.script import check_compressed_pubkey

TICKET_OUTPUT_VALUE_SAT = 1000  # contracts/bitcoin-params.json ticket_output_value_sat
DUST_RELAY_FEE_SAT_PER_KVB = 3000  # Bitcoin Core default -dustrelayfee
MAX_MONEY_SAT = 21_000_000 * 100_000_000


def _ripemd160(data: bytes) -> bytes:
    try:
        return hashlib.new("ripemd160", data).digest()
    except ValueError:  # OpenSSL 3 builds may lack it
        return _ripemd160_pure(data)


def hash160(data: bytes) -> bytes:
    return _ripemd160(hashlib.sha256(data).digest())


def p2wpkh_script(pubkey: bytes) -> bytes:
    """OP_0 <20-byte HASH160(pubkey)> for a compressed key."""
    return b"\x00\x14" + hash160(check_compressed_pubkey(pubkey))


def witness_program(script_pubkey: bytes) -> tuple[int, bytes] | None:
    """(version, program) for a segwit scriptPubKey, else None."""
    if len(script_pubkey) < 4 or len(script_pubkey) > 42:
        return None
    op = script_pubkey[0]
    if op != 0 and not 0x51 <= op <= 0x60:
        return None
    if script_pubkey[1] + 2 != len(script_pubkey):
        return None
    return (0 if op == 0 else op - 0x50), script_pubkey[2:]


def varint(n: int) -> bytes:
    if n < 0:
        raise ValueError("varint must be non-negative")
    if n < 0xFD:
        return bytes([n])
    if n <= 0xFFFF:
        return b"\xfd" + n.to_bytes(2, "little")
    if n <= 0xFFFFFFFF:
        return b"\xfe" + n.to_bytes(4, "little")
    return b"\xff" + n.to_bytes(8, "little")


@dataclass(frozen=True)
class TxOut:
    value: int
    script_pubkey: bytes

    def __post_init__(self) -> None:
        if isinstance(self.value, bool) or not isinstance(self.value, int):
            raise TypeError("value must be an integer number of satoshis")
        if not 0 <= self.value <= MAX_MONEY_SAT:
            raise ValueError(f"value out of range: {self.value}")

    def serialize(self) -> bytes:
        return (
            self.value.to_bytes(8, "little") + varint(len(self.script_pubkey)) + self.script_pubkey
        )


def dust_limit(script_pubkey: bytes, dust_relay_fee: int = DUST_RELAY_FEE_SAT_PER_KVB) -> int:
    """Smallest non-dust value for an output, using Bitcoin Core's GetDustThreshold.

    Spending a segwit output costs 32+4+1+(107/4)+4 = 67 vbytes of input, a legacy
    one 148; an output is dust if it is worth less than its own size plus that
    spend, at ``dust_relay_fee`` sat/kvB.
    """
    size = len(TxOut(0, script_pubkey).serialize())
    spend = 67 if witness_program(script_pubkey) is not None else 148
    return (size + spend) * dust_relay_fee // 1000


def check_not_dust(output: TxOut) -> TxOut:
    limit = dust_limit(output.script_pubkey)
    if output.value < limit:
        raise ValueError(f"output of {output.value} sat is dust (limit {limit} sat)")
    return output


def serialize_unsigned(outputs: list[TxOut], *, version: int = 2, locktime: int = 0) -> bytes:
    """A transaction with outputs only, for the wallet to fund (fundrawtransaction)."""
    if not outputs:
        raise ValueError("a transaction needs at least one output")
    body = b"".join(output.serialize() for output in outputs)
    return (
        version.to_bytes(4, "little")
        + varint(0)
        + varint(len(outputs))
        + body
        + locktime.to_bytes(4, "little")
    )


# --- RIPEMD-160 (fallback) ------------------------------------------------------

_RL = [
    *range(16),
    7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
    3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
    1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
    4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13,
]  # fmt: skip
_RR = [
    5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
    6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
    15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
    8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
    12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11,
]  # fmt: skip
_SL = [
    11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
    7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
    11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
    11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
    9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6,
]  # fmt: skip
_SR = [
    8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
    9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
    9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
    15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
    8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11,
]  # fmt: skip
_KL = [0x00000000, 0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xA953FD4E]
_KR = [0x50A28BE6, 0x5C4DD124, 0x6D703EF3, 0x7A6D76E9, 0x00000000]


def _rol(x: int, n: int) -> int:
    return ((x << n) | (x >> (32 - n))) & 0xFFFFFFFF


def _f(j: int, x: int, y: int, z: int) -> int:
    if j < 16:
        return x ^ y ^ z
    if j < 32:
        return (x & y) | (~x & z)
    if j < 48:
        return (x | ~y) ^ z
    if j < 64:
        return (x & z) | (y & ~z)
    return x ^ (y | ~z)


def _ripemd160_pure(data: bytes) -> bytes:
    h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0]
    message = (
        data + b"\x80" + b"\x00" * ((55 - len(data)) % 64) + (8 * len(data)).to_bytes(8, "little")
    )
    for offset in range(0, len(message), 64):
        x = [
            int.from_bytes(message[offset + 4 * i : offset + 4 * i + 4], "little")
            for i in range(16)
        ]
        al, bl, cl, dl, el = h
        ar, br, cr, dr, er = h
        for j in range(80):
            t = _rol(
                (al + (_f(j, bl, cl, dl) & 0xFFFFFFFF) + x[_RL[j]] + _KL[j // 16]) & 0xFFFFFFFF,
                _SL[j],
            )
            al, bl, cl, dl, el = el, (t + el) & 0xFFFFFFFF, bl, _rol(cl, 10), dl
            t = _rol(
                (ar + (_f(79 - j, br, cr, dr) & 0xFFFFFFFF) + x[_RR[j]] + _KR[j // 16])
                & 0xFFFFFFFF,
                _SR[j],
            )
            ar, br, cr, dr, er = er, (t + er) & 0xFFFFFFFF, br, _rol(cr, 10), dr
        t = (h[1] + cl + dr) & 0xFFFFFFFF
        h[1] = (h[2] + dl + er) & 0xFFFFFFFF
        h[2] = (h[3] + el + ar) & 0xFFFFFFFF
        h[3] = (h[4] + al + br) & 0xFFFFFFFF
        h[4] = (h[0] + bl + cr) & 0xFFFFFFFF
        h[0] = t
    return b"".join(v.to_bytes(4, "little") for v in h)
