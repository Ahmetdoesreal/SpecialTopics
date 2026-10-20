"""Reference implementation of gate message format v1 (see contracts/gate-message-v1.md).

Used by the contract tests and by the vector generator. Production code lives in
the modules (services/api, apps/wallet, apps/gate-scanner); they are tested
against the same vectors.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from ecdsa import BadSignatureError, SECP256k1, SigningKey, VerifyingKey
from ecdsa.util import sigdecode_string, sigencode_string_canonize

CONTRACTS_DIR = Path(__file__).resolve().parent.parent
TAG = "campus-tickets/gate/v1"
CURVE_ORDER = SECP256k1.order
MAX_CHALLENGE_LIFETIME_S = 120

MESSAGE_FIELDS = (
    "event_id",
    "gate_id",
    "ticket_id",
    "outpoint",
    "nonce",
    "issued_at",
    "expires_at",
)


def load_json(relative: str) -> dict:
    return json.loads((CONTRACTS_DIR / relative).read_text(encoding="utf-8"))


def build_message(fields: dict) -> bytes:
    lines = ["version=1"] + [f"{name}={fields[name]}" for name in MESSAGE_FIELDS]
    return "\n".join(lines).encode("utf-8")


def tagged_hash(tag: str, message: bytes) -> bytes:
    tag_hash = hashlib.sha256(tag.encode("utf-8")).digest()
    return hashlib.sha256(tag_hash + tag_hash + message).digest()


def message_digest(fields: dict) -> bytes:
    return tagged_hash(TAG, build_message(fields))


def pubkey_hex(privkey_hex: str) -> str:
    sk = SigningKey.from_string(bytes.fromhex(privkey_hex), curve=SECP256k1)
    return sk.get_verifying_key().to_string("compressed").hex()


def sign(privkey_hex: str, fields: dict) -> str:
    """RFC 6979 deterministic ECDSA, low-S, compact r||s hex."""
    sk = SigningKey.from_string(bytes.fromhex(privkey_hex), curve=SECP256k1)
    sig = sk.sign_digest_deterministic(
        message_digest(fields),
        hashfunc=hashlib.sha256,
        sigencode=sigencode_string_canonize,
    )
    return sig.hex()


def is_low_s(sig_hex: str) -> bool:
    _, s = sigdecode_string(bytes.fromhex(sig_hex), CURVE_ORDER)
    return 0 < s <= CURVE_ORDER // 2


def verify_signature(pubkey: str, sig_hex: str, fields: dict) -> bool:
    if not is_low_s(sig_hex):
        return False
    vk = VerifyingKey.from_string(bytes.fromhex(pubkey), curve=SECP256k1)
    try:
        return vk.verify_digest(
            bytes.fromhex(sig_hex), message_digest(fields), sigdecode=sigdecode_string
        )
    except BadSignatureError:
        return False
