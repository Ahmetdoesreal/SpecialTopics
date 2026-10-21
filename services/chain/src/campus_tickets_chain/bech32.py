"""Segwit v0 addresses (BIP173 bech32). v1+ (bech32m) is not needed for tickets."""

from __future__ import annotations

CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
_GENERATOR = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)

# Ticket outputs exist only on test networks.
HRP = {"regtest": "bcrt", "signet": "tb"}


def _polymod(values: list[int]) -> int:
    checksum = 1
    for value in values:
        top = checksum >> 25
        checksum = (checksum & 0x1FFFFFF) << 5 ^ value
        for i, generator in enumerate(_GENERATOR):
            if (top >> i) & 1:
                checksum ^= generator
    return checksum


def _expand_hrp(hrp: str) -> list[int]:
    return [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]


def _convert_bits(data: bytes | list[int], from_bits: int, to_bits: int, pad: bool) -> list[int]:
    acc = bits = 0
    out = []
    max_value = (1 << to_bits) - 1
    for value in data:
        if value < 0 or value >> from_bits:
            raise ValueError("invalid data value")
        acc = (acc << from_bits) | value
        bits += from_bits
        while bits >= to_bits:
            bits -= to_bits
            out.append((acc >> bits) & max_value)
    if pad and bits:
        out.append((acc << (to_bits - bits)) & max_value)
    elif not pad and (bits >= from_bits or (acc << (to_bits - bits)) & max_value):
        raise ValueError("invalid padding")
    return out


def encode_segwit_v0(network: str, program: bytes) -> str:
    """bech32 address for a witness v0 program (20 or 32 bytes) on regtest or signet."""
    if network not in HRP:
        raise ValueError(f"unsupported network {network!r}; tickets use {sorted(HRP)}")
    if len(program) not in (20, 32):
        raise ValueError("witness v0 program must be 20 or 32 bytes")
    hrp = HRP[network]
    data = [0] + _convert_bits(program, 8, 5, pad=True)
    polymod = _polymod(_expand_hrp(hrp) + data + [0] * 6) ^ 1
    checksum = [(polymod >> 5 * (5 - i)) & 31 for i in range(6)]
    return hrp + "1" + "".join(CHARSET[d] for d in data + checksum)


def decode_segwit_v0(network: str, address: str) -> bytes:
    """Witness program of a v0 address on ``network``; raises ValueError if invalid."""
    if network not in HRP:
        raise ValueError(f"unsupported network {network!r}")
    if address.lower() != address and address.upper() != address:
        raise ValueError("mixed-case address")
    address = address.lower()
    hrp, sep, rest = address.rpartition("1")
    if not sep or hrp != HRP[network] or len(rest) < 7 or len(address) > 90:
        raise ValueError("wrong network or malformed address")
    if any(c not in CHARSET for c in rest):
        raise ValueError("invalid character")
    data = [CHARSET.index(c) for c in rest]
    if _polymod(_expand_hrp(hrp) + data) != 1:
        raise ValueError("bad checksum")
    if data[0] != 0:
        raise ValueError("only witness version 0 is supported")
    program = bytes(_convert_bits(data[1:-6], 5, 8, pad=False))
    if len(program) not in (20, 32):
        raise ValueError("bad witness program length")
    return program
