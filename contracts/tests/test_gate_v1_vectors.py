"""Gate message format v1: the shared test vectors agree with the spec."""

from __future__ import annotations

import gate_v1
import pytest
from jsonschema import Draft202012Validator, ValidationError

VECTORS = gate_v1.load_json("test-vectors/gate-v1.json")
CHALLENGE_SCHEMA = Draft202012Validator(gate_v1.load_json("schemas/gate-challenge.schema.json"))
RESPONSE_SCHEMA = Draft202012Validator(gate_v1.load_json("schemas/gate-response.schema.json"))


def reference_verify(response: dict) -> str | None:
    """Steps 1, 2 and 6 of the verification order; stateful checks are the modules' job."""
    if response.get("v") != 1:
        return "unsupported_version"
    try:
        RESPONSE_SCHEMA.validate(response)
    except ValidationError:
        return "malformed"
    if not gate_v1.verify_signature(response["pubkey"], response["sig"], response):
        return "bad_signature"
    return None


def test_vector_file_uses_the_v1_tag():
    assert VECTORS["tag"] == gate_v1.TAG == "campus-tickets/gate/v1"
    assert VECTORS["valid"] and VECTORS["invalid"]


@pytest.mark.parametrize("vector", VECTORS["valid"], ids=lambda v: v["description"])
class TestValidVectors:
    def test_payloads_match_schemas(self, vector):
        CHALLENGE_SCHEMA.validate(vector["challenge"])
        RESPONSE_SCHEMA.validate(vector["response"])

    def test_challenge_lifetime_is_within_limit(self, vector):
        c = vector["challenge"]
        assert 0 < c["expires_at"] - c["issued_at"] <= gate_v1.MAX_CHALLENGE_LIFETIME_S

    def test_response_echoes_challenge(self, vector):
        for key in ("event_id", "gate_id", "nonce", "issued_at", "expires_at"):
            assert vector["response"][key] == vector["challenge"][key]

    def test_message_and_digest(self, vector):
        r = vector["response"]
        assert gate_v1.build_message(r).hex() == vector["message_hex"]
        assert gate_v1.message_digest(r).hex() == vector["digest_hex"]
        assert gate_v1.build_message(r).decode().startswith("version=1\nevent_id=")

    def test_pubkey_derives_from_test_key(self, vector):
        assert gate_v1.pubkey_hex(vector["privkey_test_only"]) == vector["response"]["pubkey"]

    def test_signature_is_deterministic_low_s_and_verifies(self, vector):
        r = vector["response"]
        assert gate_v1.sign(vector["privkey_test_only"], r) == r["sig"]
        assert gate_v1.is_low_s(r["sig"])
        assert reference_verify(r) is None


@pytest.mark.parametrize("vector", VECTORS["invalid"], ids=lambda v: v["description"])
def test_invalid_vectors_are_rejected_with_expected_reason(vector):
    assert reference_verify(vector["response"]) == vector["expected_reason"]


def test_domain_tag_changes_digest():
    r = VECTORS["valid"][0]["response"]
    message = gate_v1.build_message(r)
    assert gate_v1.tagged_hash("campus-tickets/gate/v2", message) != gate_v1.message_digest(r)
