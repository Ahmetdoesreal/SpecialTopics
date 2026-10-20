"""Packaged JSON-LD context and sample records (MODEL-01)."""

from __future__ import annotations

import json
from importlib import resources
from typing import Any

CONTEXT_URL = "https://campus-tickets.example/contexts/tickets.jsonld"
BASE_IRI = "https://campus-tickets.example/"

_ROOT = resources.files(__package__)


def load_context() -> dict[str, Any]:
    """Return the JSON-LD context document (the object holding ``@context``)."""
    return json.loads(_ROOT.joinpath("context/tickets.context.jsonld").read_text("utf-8"))


def example_names() -> list[str]:
    """Names of the packaged sample records, without the ``.jsonld`` suffix."""
    return sorted(
        entry.name.removesuffix(".jsonld")
        for entry in _ROOT.joinpath("examples").iterdir()
        if entry.name.endswith(".jsonld")
    )


def load_example(name: str) -> dict[str, Any]:
    """Load one packaged sample record by name."""
    if name not in example_names():
        raise KeyError(f"unknown example: {name}")
    return json.loads(_ROOT.joinpath(f"examples/{name}.jsonld").read_text("utf-8"))
