"""Bitcoin script primitives: opcodes, minimal pushes, script numbers, pubkeys.

Only what the ticket scripts need, written out so every byte is reviewable.
Encodings follow Bitcoin Core (script/script.h) and the segwit v0 policy rules
(minimal pushes, compressed public keys).
"""

from __future__ import annotations

OP_0 = 0x00
OP_PUSHDATA1 = 0x4C
OP_PUSHDATA2 = 0x4D
OP_1NEGATE = 0x4F
OP_1 = 0x51
OP_16 = 0x60
OP_IF = 0x63
OP_ELSE = 0x67
OP_ENDIF = 0x68
OP_DROP = 0x75
OP_CHECKSIG = 0xAC
OP_CHECKSIGVERIFY = 0xAD
OP_CHECKLOCKTIMEVERIFY = 0xB1

OPCODE_NAMES = {
    OP_0: "0",
    OP_1NEGATE: "-1",
    OP_IF: "OP_IF",
    OP_ELSE: "OP_ELSE",
    OP_ENDIF: "OP_ENDIF",
    OP_DROP: "OP_DROP",
    OP_CHECKSIG: "OP_CHECKSIG",
    OP_CHECKSIGVERIFY: "OP_CHECKSIGVERIFY",
    OP_CHECKLOCKTIMEVERIFY: "OP_CHECKLOCKTIMEVERIFY",
}

# secp256k1 field prime; y^2 = x^3 + 7 (mod P)
_P = 2**256 - 2**32 - 977


def push_data(data: bytes) -> bytes:
    """Minimal push of ``data`` (BIP62 rule 3), as Core's MINIMALDATA policy requires."""
    if len(data) == 0:
        return bytes([OP_0])
    if len(data) == 1 and 1 <= data[0] <= 16:
        return bytes([OP_1 + data[0] - 1])
    if len(data) == 1 and data[0] == 0x81:
        return bytes([OP_1NEGATE])
    if len(data) <= 75:
        return bytes([len(data)]) + data
    if len(data) <= 0xFF:
        return bytes([OP_PUSHDATA1, len(data)]) + data
    if len(data) <= 0xFFFF:
        return bytes([OP_PUSHDATA2]) + len(data).to_bytes(2, "little") + data
    raise ValueError("push larger than 65535 bytes is not supported")


def script_num(value: int) -> bytes:
    """CScriptNum encoding: minimal little-endian with a sign bit."""
    if value == 0:
        return b""
    negative = value < 0
    magnitude = abs(value)
    out = bytearray()
    while magnitude:
        out.append(magnitude & 0xFF)
        magnitude >>= 8
    if out[-1] & 0x80:
        out.append(0x80 if negative else 0x00)
    elif negative:
        out[-1] |= 0x80
    return bytes(out)


def push_int(value: int) -> bytes:
    """Minimal push of an integer (OP_0, OP_1..OP_16, OP_1NEGATE or a script number)."""
    if value == 0:
        return bytes([OP_0])
    if value == -1:
        return bytes([OP_1NEGATE])
    if 1 <= value <= 16:
        return bytes([OP_1 + value - 1])
    return push_data(script_num(value))


def check_compressed_pubkey(pubkey: bytes) -> bytes:
    """Validate a 33-byte compressed secp256k1 point (segwit v0 requires compressed keys)."""
    if not isinstance(pubkey, bytes | bytearray) or len(pubkey) != 33:
        raise ValueError("public key must be 33 bytes (compressed)")
    if pubkey[0] not in (0x02, 0x03):
        raise ValueError("public key must start with 0x02 or 0x03")
    x = int.from_bytes(pubkey[1:], "big")
    if x >= _P:
        raise ValueError("public key x coordinate is not a field element")
    y_squared = (pow(x, 3, _P) + 7) % _P
    y = pow(y_squared, (_P + 1) // 4, _P)
    if (y * y) % _P != y_squared:
        raise ValueError("public key is not a point on secp256k1")
    return bytes(pubkey)


def disassemble(script: bytes) -> str:
    """Core-style ASM for the opcodes used here (pushes as hex, small ints as numbers)."""
    parts: list[str] = []
    i = 0
    while i < len(script):
        op = script[i]
        i += 1
        if 1 <= op <= 75:
            data = script[i : i + op]
            if len(data) != op:
                raise ValueError("truncated push")
            parts.append(_asm_push(data))
            i += op
        elif op == OP_PUSHDATA1:
            size = script[i]
            parts.append(_asm_push(script[i + 1 : i + 1 + size]))
            i += 1 + size
        elif OP_1 <= op <= OP_16:
            parts.append(str(op - OP_1 + 1))
        elif op in OPCODE_NAMES:
            parts.append(OPCODE_NAMES[op])
        else:
            raise ValueError(f"unsupported opcode 0x{op:02x}")
    return " ".join(parts)


def _asm_push(data: bytes) -> str:
    # Core prints pushes of up to 4 bytes as script numbers.
    if len(data) <= 4:
        value = int.from_bytes(data, "little")
        if data and data[-1] & 0x80:
            value = -(value & ~(0x80 << (8 * (len(data) - 1))))
        return str(value)
    return data.hex()
