"""Gate message format v1: field checks, tagged digest and low-S ECDSA verification.

Mirrors contracts/gate-message-v1.md; contracts/test-vectors/gate-v1.json is the
shared test suite for this module, the wallet and the offline gate.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any

from ecdsa import BadSignatureError, SECP256k1, VerifyingKey
from ecdsa.errors import MalformedPointError
from ecdsa.util import sigdecode_string

VERSION = 1
TAG = "campus-tickets/gate/v1"
MAX_CHALLENGE_LIFETIME_S = 120
CURVE_ORDER = SECP256k1.order

MESSAGE_FIELDS = (
    "event_id",
    "gate_id",
    "ticket_id",
    "outpoint",
    "nonce",
    "issued_at",
    "expires_at",
)
RESPONSE_FIELDS = ("v", "type", *MESSAGE_FIELDS, "pubkey", "sig")

SLUG_PATTERN = _SLUG = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_OUTPOINT = re.compile(r"^[0-9a-f]{64}:[0-9]{1,10}$")
_NONCE = re.compile(r"^[0-9a-f]{64}$")
_PUBKEY = re.compile(r"^0[23][0-9a-f]{64}$")
_SIG = re.compile(r"^[0-9a-f]{128}$")
MAX_UNIX_TIME = 9_999_999_999


def _unix_time(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_UNIX_TIME


def _matches(pattern: re.Pattern[str], value: Any) -> bool:
    # fullmatch, so a trailing "\n" (which "$" would allow) is rejected.
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def is_valid_outpoint(value: Any) -> bool:
    return _matches(_OUTPOINT, value)


def is_well_formed_response(body: Any) -> bool:
    """contracts/schemas/gate-response.schema.json, without a schema library."""
    if not isinstance(body, dict) or set(body) != set(RESPONSE_FIELDS):
        return False
    return (
        body["v"] == VERSION
        and not isinstance(body["v"], bool)
        and body["type"] == "gate-response"
        and _matches(_SLUG, body["event_id"])
        and _matches(_SLUG, body["gate_id"])
        and _matches(_OUTPOINT, body["ticket_id"])
        and _matches(_OUTPOINT, body["outpoint"])
        and _matches(_NONCE, body["nonce"])
        and _unix_time(body["issued_at"])
        and _unix_time(body["expires_at"])
        and _matches(_PUBKEY, body["pubkey"])
        and _matches(_SIG, body["sig"])
    )


def build_message(fields: dict[str, Any]) -> bytes:
    lines = [f"version={VERSION}"] + [f"{name}={fields[name]}" for name in MESSAGE_FIELDS]
    return "\n".join(lines).encode("utf-8")


def tagged_hash(tag: str, message: bytes) -> bytes:
    tag_hash = hashlib.sha256(tag.encode("utf-8")).digest()
    return hashlib.sha256(tag_hash + tag_hash + message).digest()


def message_digest(fields: dict[str, Any]) -> bytes:
    return tagged_hash(TAG, build_message(fields))


def is_low_s(sig: bytes) -> bool:
    s = int.from_bytes(sig[32:], "big")
    return 0 < s <= CURVE_ORDER // 2


def verify_signature(pubkey_hex: str, sig_hex: str, fields: dict[str, Any]) -> bool:
    """True only for a low-S compact signature by ``pubkey`` over the v1 digest."""
    try:
        sig = bytes.fromhex(sig_hex)
        if len(sig) != 64 or not is_low_s(sig):
            return False
        key = VerifyingKey.from_string(bytes.fromhex(pubkey_hex), curve=SECP256k1)
        return key.verify_digest(sig, message_digest(fields), sigdecode=sigdecode_string)
    except (BadSignatureError, MalformedPointError, ValueError):
        return False
