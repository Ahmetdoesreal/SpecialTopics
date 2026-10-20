"""Regenerate contracts/test-vectors/gate-v1.json.

Run from the repo root:  uv run python contracts/tools/gen_gate_vectors.py

Keys are derived from fixed labels and are TEST-ONLY: never fund them.
Output is deterministic (RFC 6979), so re-running yields an identical file.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tests"))

import gate_v1  # noqa: E402
from ecdsa.util import sigdecode_string, sigencode_string  # noqa: E402

OUT = gate_v1.CONTRACTS_DIR / "test-vectors" / "gate-v1.json"


def test_key(label: str) -> str:
    return hashlib.sha256(f"campus-tickets TEST ONLY {label}".encode()).hexdigest()


def response(privkey: str, fields: dict, **overrides) -> dict:
    body = {"v": 1, "type": "gate-response", **fields}
    body["pubkey"] = gate_v1.pubkey_hex(privkey)
    body["sig"] = gate_v1.sign(privkey, fields)
    body.update(overrides)
    return body


def high_s(sig_hex: str) -> str:
    r, s = sigdecode_string(bytes.fromhex(sig_hex), gate_v1.CURVE_ORDER)
    return sigencode_string(r, gate_v1.CURVE_ORDER - s, gate_v1.CURVE_ORDER).hex()


def main() -> None:
    holder = test_key("holder-1")
    other = test_key("holder-2")

    base = {
        "event_id": "spring-fest-2027",
        "gate_id": "north-1",
        "ticket_id": "aa" * 32 + ":0",
        "outpoint": "bb" * 32 + ":0",
        "nonce": hashlib.sha256(b"campus-tickets TEST ONLY nonce-1").hexdigest(),
        "issued_at": 1810317600,
        "expires_at": 1810317660,
    }
    transferred = {
        **base,
        "gate_id": "south_2",
        "ticket_id": "aa" * 32 + ":17",
        "outpoint": "cc" * 32 + ":1",
        "nonce": hashlib.sha256(b"campus-tickets TEST ONLY nonce-2").hexdigest(),
    }

    valid = []
    for description, fields in (
        ("assigned ticket at its first holder outpoint", base),
        ("transferred ticket, outpoint differs from ticket_id", transferred),
    ):
        challenge = {"v": 1, "type": "gate-challenge"}
        challenge.update({k: fields[k] for k in ("event_id", "gate_id", "nonce")})
        challenge.update({k: fields[k] for k in ("issued_at", "expires_at")})
        valid.append(
            {
                "description": description,
                "privkey_test_only": holder,
                "challenge": challenge,
                "response": response(holder, fields),
                "message_hex": gate_v1.build_message(fields).hex(),
                "digest_hex": gate_v1.message_digest(fields).hex(),
            }
        )

    good = response(holder, base)
    untagged_sig = gate_v1.SigningKey.from_string(
        bytes.fromhex(holder), curve=gate_v1.SECP256k1
    ).sign_digest_deterministic(
        hashlib.sha256(gate_v1.build_message(base)).digest(),
        hashfunc=hashlib.sha256,
        sigencode=gate_v1.sigencode_string_canonize,
    )

    invalid = [
        {
            "description": "nonce changed after signing",
            "response": {**good, "nonce": "00" * 32},
            "expected_reason": "bad_signature",
        },
        {
            "description": "signed by a different key than the presented pubkey",
            "response": {**response(other, base), "pubkey": gate_v1.pubkey_hex(holder)},
            "expected_reason": "bad_signature",
        },
        {
            "description": "high-S form of an otherwise valid signature",
            "response": {**good, "sig": high_s(good["sig"])},
            "expected_reason": "bad_signature",
        },
        {
            "description": "signature over plain SHA256 of the message (no domain tag)",
            "response": {**good, "sig": untagged_sig.hex()},
            "expected_reason": "bad_signature",
        },
        {
            "description": "unsupported format version",
            "response": {**good, "v": 2},
            "expected_reason": "unsupported_version",
        },
        {
            "description": "newline injected into event_id",
            "response": {**good, "event_id": "spring-fest-2027\ngate_id=x"},
            "expected_reason": "malformed",
        },
    ]

    doc = {
        "format": "gate-message-v1",
        "tag": gate_v1.TAG,
        "note": "Keys are TEST ONLY and derived from public labels. Never fund them.",
        "valid": valid,
        "invalid": invalid,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
