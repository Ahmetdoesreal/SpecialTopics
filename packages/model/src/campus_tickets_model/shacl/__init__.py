"""SHACL shapes and validation (MODEL-03, MODEL-04).

Shapes live next to this module as Turtle files and ship with the package:

- ``event.ttl``    EventShape: schema:MusicEvent records
- ``resale.ttl``   ResaleRuleShape: an Offer's price, resaleCap <= price, maxTransfers <= 3
- ``ticket.ttl``   TicketShape: schema:Ticket records and PROV-O ticket nodes
- ``transfer.ttl`` TransferShape: ct:Transfer / ct:Assignment moves
- ``checkin.ttl``  CheckInShape: gate check-ins
- ``prefixes.ttl`` prefixes for the SPARQL constraints (sh:declare)
- ``version.ttl``  the shapes graph's version (owl:versionInfo, MODEL-05)

Shape versioning (MODEL-05): ``SHAPES_VERSION`` is read from ``version.ttl``;
``shapes.lock.json`` keeps the sha256 of each shape file for that version, so a
changed shape without a version bump fails the tests. After a bump,
``python -m campus_tickets_model.shacl lock`` writes the new hashes.

Rules that span several nodes (status vs holder, transfer count, price vs the
event's resale cap, no transfer after check-in, one check-in per ticket) are
SPARQL constraints; they apply when the graph holds the nodes they need, so
validate the union of the relevant records to check them.

``validate`` takes a graph or a JSON-LD record and returns plain ``Violation``
records, sorted for stable output, so callers (API-02) can map them to fields.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from functools import cache
from importlib.resources import files
from typing import Any

from pyshacl import validate as pyshacl_validate
from rdflib import RDF, Graph, Literal, Node, URIRef
from rdflib.namespace import OWL, SH

from campus_tickets_model.rdf import CT, jsonld_to_graph

SHAPE_FILES = (
    "prefixes.ttl",
    "event.ttl",
    "resale.ttl",
    "ticket.ttl",
    "transfer.ttl",
    "checkin.ttl",
    "version.ttl",
)
LOCK_FILE = "shapes.lock.json"
SHAPES_IRI = URIRef("https://campus-tickets.example/shapes")
EVENT_SHAPE = CT.EventShape
RESALE_RULE_SHAPE = CT.ResaleRuleShape
TICKET_SHAPE = CT.TicketShape
TRANSFER_SHAPE = CT.TransferShape
CHECK_IN_SHAPE = CT.CheckInShape
MAX_TRANSFERS = 3


def shapes_text(name: str) -> str:
    if name not in SHAPE_FILES:
        raise ValueError(f"unknown shapes file {name!r}; expected one of {SHAPE_FILES}")
    return (files(__name__) / name).read_text(encoding="utf-8")


@cache
def _shapes() -> Graph:
    graph = Graph(bind_namespaces="none")
    for name in SHAPE_FILES:
        graph.parse(data=shapes_text(name), format="turtle")
    return graph


def shapes_version() -> str:
    """``owl:versionInfo`` of the shapes graph (version.ttl)."""
    version = _shapes().value(SHAPES_IRI, OWL.versionInfo)
    if version is None:
        raise RuntimeError("version.ttl has no owl:versionInfo")
    return str(version)


def shape_hashes() -> dict[str, str]:
    """sha256 of every shape file except version.ttl, as in shapes.lock.json."""
    return {
        name: hashlib.sha256(shapes_text(name).encode()).hexdigest()
        for name in SHAPE_FILES
        if name != "version.ttl"
    }


def read_lock() -> dict:
    return json.loads((files(__name__) / LOCK_FILE).read_text(encoding="utf-8"))


def lock_problem() -> str | None:
    """None when the lock matches the shapes and their version, else why not."""
    lock = read_lock()
    changed = sorted(n for n, h in shape_hashes().items() if lock["files"].get(n) != h)
    if lock["version"] != shapes_version():
        return (
            f"version.ttl says {shapes_version()}, the lock {lock['version']}: run the lock command"
        )
    if changed:
        return (
            f"{', '.join(changed)} changed but the version is still {shapes_version()}: "
            "bump owl:versionInfo in version.ttl (see its rules), add a CHANGES.md line, "
            "then run python -m campus_tickets_model.shacl lock"
        )
    return None


def load_shapes() -> Graph:
    """All shapes in one new graph (a copy: callers may modify it)."""
    copy = Graph(bind_namespaces="none")
    for prefix, namespace in _shapes().namespaces():
        copy.bind(prefix, namespace)
    for triple in _shapes():
        copy.add(triple)
    return copy


def _text(node: Node | None) -> str | None:
    return None if node is None else str(node)


def _local(node: Node | None) -> str | None:
    if node is None:
        return None
    text = str(node)
    return text.rsplit("#", 1)[-1].rsplit("/", 1)[-1]


@dataclass(frozen=True, order=True)
class Violation:
    """One sh:ValidationResult, as plain strings."""

    focus_node: str
    path: str | None
    component: str | None  # e.g. "LessThanOrEqualsConstraintComponent"
    message: str
    value: str | None
    source_shape: str | None
    severity: str | None  # "Violation", "Warning" or "Info"
    # Every sh:message of the shape by language ("en", "tr"; "" if untagged),
    # MODEL-05. ``message`` is the English one, as before.
    messages: tuple[tuple[str, str], ...] = ()
    constraint: str | None = None  # sh:sourceConstraint: the SPARQL rule's node

    def message_in(self, lang: str) -> str:
        """The shape's message in ``lang``, else the English one."""
        found = dict(self.messages)
        return found.get(lang) or self.message


@dataclass(frozen=True)
class ValidationResult:
    conforms: bool
    violations: tuple[Violation, ...]
    report: Graph
    shapes_version: str = ""

    def for_path(self, path: URIRef | str) -> tuple[Violation, ...]:
        return tuple(v for v in self.violations if v.path == str(path))


def _messages_of(report: Graph, result: Node) -> dict[str, str]:
    """Every language's message for a result. pyshacl copies only one sh:message
    of a SPARQL constraint into the report, so the messages are read from the
    constraint (sh:sourceConstraint) or the shape itself when they are there."""
    texts: dict[str, str] = {}
    for owner in (report.value(result, SH.sourceConstraint), report.value(result, SH.sourceShape)):
        if owner is None:
            continue
        for message in _shapes().objects(owner, SH.message):
            if isinstance(message, Literal):
                texts.setdefault(message.language or "", str(message))
        if texts:
            return texts
    for message in report.objects(result, SH.resultMessage):
        if isinstance(message, Literal):
            texts.setdefault(message.language or "", str(message))
    return texts


def _violations(report: Graph) -> tuple[Violation, ...]:
    found = []
    for result in report.subjects(RDF.type, SH.ValidationResult):
        texts = _messages_of(report, result)
        value = report.value(result, SH.value)
        found.append(
            Violation(
                focus_node=str(report.value(result, SH.focusNode)),
                path=_text(report.value(result, SH.resultPath)),
                component=_local(report.value(result, SH.sourceConstraintComponent)),
                message=texts.get("en") or texts.get("") or next(iter(texts.values()), ""),
                messages=tuple(sorted(texts.items())),
                constraint=_text(report.value(result, SH.sourceConstraint)),
                value=_text(value),
                source_shape=_text(report.value(result, SH.sourceShape)),
                severity=_local(report.value(result, SH.resultSeverity)),
            )
        )
    return tuple(sorted(found, key=lambda v: (v.focus_node, v.path or "", v.component or "")))


def validate(data: Graph | dict[str, Any] | list[Any]) -> ValidationResult:
    """Validate a graph or JSON-LD record(s) against every shape (no inference)."""
    graph = data if isinstance(data, Graph) else jsonld_to_graph(data)
    conforms, report, _ = pyshacl_validate(
        graph,
        shacl_graph=_shapes(),
        inference="none",
        abort_on_first=False,
        allow_infos=True,
        allow_warnings=True,
    )
    return ValidationResult(
        conforms=bool(conforms),
        violations=_violations(report),
        report=report,
        shapes_version=shapes_version(),
    )


__all__ = [
    "SHAPES_IRI",
    "lock_problem",
    "shape_hashes",
    "shapes_version",
    "EVENT_SHAPE",
    "MAX_TRANSFERS",
    "RESALE_RULE_SHAPE",
    "SHAPE_FILES",
    "ValidationResult",
    "Violation",
    "load_shapes",
    "shapes_text",
    "validate",
]
