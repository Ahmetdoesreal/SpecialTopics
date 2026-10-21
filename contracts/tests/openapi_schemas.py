"""Validate JSON against contracts/openapi.yaml schemas (OpenAPI 3.1 = JSON Schema 2020-12).

Relative refs such as ./schemas/error.schema.json resolve to the files next to the
spec, so components and standalone schemas validate together.
"""

from __future__ import annotations

import json
from functools import cache
from typing import Any
from urllib.parse import urljoin

import yaml
from gate_v1 import CONTRACTS_DIR
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

OPENAPI_PATH = CONTRACTS_DIR / "openapi.yaml"
OPENAPI_URI = OPENAPI_PATH.as_uri()


@cache
def openapi() -> dict[str, Any]:
    return yaml.safe_load(OPENAPI_PATH.read_text(encoding="utf-8"))


@cache
def _registry() -> Registry:
    resources = [(OPENAPI_URI, DRAFT202012.create_resource(openapi()))]
    for path in sorted((CONTRACTS_DIR / "schemas").glob("*.schema.json")):
        contents = json.loads(path.read_text(encoding="utf-8"))
        resources.append((path.as_uri(), Resource.from_contents(contents)))
    return Registry().with_resources(resources)


def validator(ref: str) -> Draft202012Validator:
    """Validator for a ref relative to the spec, e.g. '#/components/schemas/Event'."""
    absolute = urljoin(OPENAPI_URI, ref)
    return Draft202012Validator(
        {"$ref": absolute}, registry=_registry(), format_checker=FormatChecker()
    )


def component(name: str) -> Draft202012Validator:
    return validator(f"#/components/schemas/{name}")


def errors(ref: str, instance: Any) -> list[str]:
    return [error.message for error in validator(ref).iter_errors(instance)]
