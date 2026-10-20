"""Every contract file is well-formed and self-consistent."""

from __future__ import annotations

import json

import pytest
from gate_v1 import CONTRACTS_DIR, load_json
from jsonschema import Draft202012Validator
from openapi_spec_validator import validate
from openapi_spec_validator.readers import read_from_filename

SCHEMA_FILES = sorted((CONTRACTS_DIR / "schemas").glob("*.schema.json"))


def test_openapi_is_valid_3_1():
    spec, base_uri = read_from_filename(str(CONTRACTS_DIR / "openapi.yaml"))
    assert spec["openapi"].startswith("3.1")
    validate(spec, base_uri=base_uri)


@pytest.mark.parametrize("path", SCHEMA_FILES, ids=lambda p: p.name)
def test_json_schemas_are_valid_draft_2020_12(path):
    Draft202012Validator.check_schema(json.loads(path.read_text(encoding="utf-8")))


def test_openapi_validation_example_matches_error_schema():
    spec, _ = read_from_filename(str(CONTRACTS_DIR / "openapi.yaml"))
    example = spec["components"]["responses"]["ValidationError"]["content"][
        "application/problem+json"
    ]["example"]
    Draft202012Validator(load_json("schemas/error.schema.json")).validate(example)


def test_bitcoin_params_match_schema():
    Draft202012Validator(load_json("schemas/bitcoin-params.schema.json")).validate(
        load_json("bitcoin-params.json")
    )


def test_ticket_output_value_is_above_dust_for_every_output_type():
    params = load_json("bitcoin-params.json")
    value = params["ticket_output_value_sat"]
    assert value == 1000
    for output_type, limit in params["dust_limit_sat"].items():
        assert value > limit, f"{output_type} output of {value} sat would be dust"


def test_cltv_default_is_event_end_plus_288_blocks():
    cltv = load_json("bitcoin-params.json")["cltv"]
    assert cltv == {"anchor": "event_end_block", "default_delta_blocks": 288, "configurable": True}


def test_gate_ticket_list_schema_requires_offline_fields():
    item = load_json("schemas/gate-ticket-list.schema.json")["properties"]["tickets"]["items"]
    assert set(item["required"]) == {"ticket_id", "outpoint", "holder_pubkey", "witness_script_hex"}
