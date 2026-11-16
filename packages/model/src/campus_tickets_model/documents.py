"""IRI documents and content negotiation (MODEL-07).

Every project IRI (``/event/{id}``, ``/ticket/{txid}:{vout}``, ``/output/...``,
``/tx/{txid}``, ``/key/{pubkey}``) dereferences to a small RDF document cut out of
the store's graph. This module builds that document and turns it into bytes in
the format the client asked for; the HTTP route that serves it is ``API-05``.

* :func:`negotiate` picks a media type from an ``Accept`` header (RFC 9110 q-values,
  ``type/*`` and ``*/*`` wildcards). No header, or ``*/*``, means JSON-LD.
* :func:`document_for` selects the triples that describe one IRI: its concise
  bounded description plus the nodes a reader needs to make sense of it
  (an event's offer, a ticket's outputs and the moves between them, ...).
* :func:`render` serializes a graph into a :class:`Representation` with the
  ``Content-Type`` and ``Vary: Accept`` headers to send.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from rdflib import BNode, Graph, URIRef
from rdflib.term import Node

from campus_tickets_model.iri import offer_iri, parse_iri
from campus_tickets_model.prov import PROV
from campus_tickets_model.rdf import CT, MEDIA_TYPES, SCHEMA, new_graph, serialize

JSON_LD = "application/ld+json"
TURTLE = "text/turtle"
N_TRIPLES = "application/n-triples"
DEFAULT_MEDIA_TYPE = JSON_LD
# Media types a client may ask for -> the one served. Plain JSON clients get JSON-LD,
# which is JSON; the response still says application/ld+json.
ALIASES = {"application/json": JSON_LD}
OFFERED = (JSON_LD, TURTLE, N_TRIPLES)


class NotAcceptable(ValueError):
    """No offered media type satisfies the Accept header (HTTP 406)."""

    def __init__(self, accept: str, offered: tuple[str, ...]):
        super().__init__(f"none of {', '.join(offered)} is acceptable for {accept!r}")
        self.accept = accept
        self.offered = offered


@dataclass(frozen=True)
class MediaRange:
    """One entry of an Accept header."""

    type: str
    subtype: str
    q: float = 1.0
    params: dict[str, str] = field(default_factory=dict)

    @property
    def specificity(self) -> int:
        if self.type == "*":
            return 0
        if self.subtype == "*":
            return 1
        return 2 + bool(self.params)

    def matches(self, media_type: str) -> bool:
        kind, _, sub = media_type.partition("/")
        return self.type in ("*", kind) and self.subtype in ("*", sub)


def _parse_q(value: str) -> float | None:
    try:
        q = float(value)
    except ValueError:
        return None
    return q if 0.0 <= q <= 1.0 else None


def parse_accept(header: str | None) -> list[MediaRange]:
    """Parse an Accept header; malformed entries are skipped (RFC 9110 §12.5.1)."""
    ranges = []
    for item in (header or "").split(","):
        media, *raw_params = (part.strip() for part in item.split(";"))
        kind, slash, sub = media.lower().partition("/")
        if not slash or not kind or not sub or (kind == "*" and sub != "*"):
            continue
        q, params, valid = 1.0, {}, True
        for raw in raw_params:
            name, eq, value = raw.partition("=")
            name, value = name.strip().lower(), value.strip().strip('"')
            if not eq or not name:
                continue
            if name == "q":
                parsed = _parse_q(value)
                if parsed is None:
                    valid = False
                    break
                q = parsed
            else:
                params[name] = value
        if valid:
            ranges.append(MediaRange(kind, sub, q, params))
    return ranges


def negotiate(accept: str | None, offered: tuple[str, ...] = OFFERED) -> str:
    """The media type to serve for ``accept``; :class:`NotAcceptable` if there is none.

    The most specific matching range sets each offer's q (so ``text/*;q=0.1,
    text/turtle`` gives Turtle q=1); the best q wins and ties go to the earlier
    offer, so ``*/*`` and an empty header serve ``offered[0]`` (JSON-LD).
    Aliases (``application/json``) are matched as the type they stand for.
    """
    ranges = parse_accept(accept)
    if not (accept or "").strip():
        return offered[0]
    for media_range in list(ranges):
        alias = ALIASES.get(f"{media_range.type}/{media_range.subtype}")
        if alias:
            kind, _, sub = alias.partition("/")
            ranges.append(MediaRange(kind, sub, media_range.q, media_range.params))
    best, best_q = None, 0.0
    for media_type in offered:
        matching = [r for r in ranges if r.matches(media_type)]
        if not matching:
            continue
        q = max(matching, key=lambda r: (r.specificity, r.q)).q
        if q > best_q:
            best, best_q = media_type, q
    if best is None:
        raise NotAcceptable(accept or "", offered)
    return best


def media_type_for(fmt: str) -> str:
    """``json-ld`` / ``turtle`` / ``nt`` -> its media type (for a ``?format=`` override)."""
    for media_type, name in MEDIA_TYPES.items():
        if name == fmt:
            return media_type
    raise ValueError(f"unsupported format {fmt!r}; expected one of {tuple(MEDIA_TYPES.values())}")


@dataclass(frozen=True)
class Representation:
    """A serialized document and the headers that go with it."""

    media_type: str
    body: str

    @property
    def content_type(self) -> str:
        return f"{self.media_type}; charset=utf-8"

    @property
    def headers(self) -> dict[str, str]:
        return {"Content-Type": self.content_type, "Vary": "Accept"}


def render(graph: Graph, media_type: str = DEFAULT_MEDIA_TYPE) -> Representation:
    """Serialize ``graph`` as ``media_type`` (one of :data:`OFFERED` or an alias)."""
    media_type = ALIASES.get(media_type, media_type)
    if media_type not in MEDIA_TYPES:
        raise NotAcceptable(media_type, OFFERED)
    return Representation(media_type, serialize(graph, MEDIA_TYPES[media_type]))


def respond(graph: Graph, accept: str | None) -> Representation:
    """negotiate + render in one call."""
    return render(graph, negotiate(accept))


# --- Selecting the document ------------------------------------------------------------


def _bind(source: Graph, target: Graph) -> None:
    for prefix, namespace in source.namespaces():
        if prefix and prefix not in dict(target.namespaces()):
            target.bind(prefix, namespace)


def describe(source: Graph, node: Node, target: Graph | None = None) -> Graph:
    """Concise bounded description: ``node``'s triples, following blank nodes."""
    out = target if target is not None else new_graph()
    _bind(source, out)
    pending, seen = [node], set()
    while pending:
        subject = pending.pop()
        if subject in seen:
            continue
        seen.add(subject)
        for triple in source.triples((subject, None, None)):
            out.add(triple)
            if isinstance(triple[2], BNode):
                pending.append(triple[2])
    return out


def _describe_all(source: Graph, nodes, target: Graph) -> None:
    for node in sorted(set(nodes), key=str):
        describe(source, node, target)


def _event(source: Graph, iri: URIRef, out: Graph) -> None:
    event_id = str(iri).rsplit("/", 1)[1]
    # The offer (price, resale rule), the venue and the organizer are separate nodes.
    related = set(source.objects(iri, SCHEMA.offers)) | {offer_iri(event_id)}
    related |= set(source.objects(iri, SCHEMA.location))
    related |= set(source.objects(iri, SCHEMA.organizer))
    _describe_all(source, [n for n in related if (n, None, None) in source], out)


def _ticket(source: Graph, iri: URIRef, out: Graph) -> None:
    # The ticket's history: every output that held it, the activities that created
    # and spent them (mint, assignment, transfers) and its check-in.
    outputs = set(source.subjects(PROV.specializationOf, iri))
    activities = {a for o in outputs for a in source.objects(o, PROV.wasGeneratedBy)}
    activities |= {a for o in outputs for a in source.subjects(PROV.used, o)}
    activities |= set(source.subjects(CT.ticket, iri))
    _describe_all(source, outputs | activities, out)
    # A mint activity generates every ticket of the event; keep only this ticket's.
    for activity in activities:
        for generated in list(out.objects(activity, PROV.generated)):
            if generated not in outputs:
                out.remove((activity, PROV.generated, generated))


def _output(source: Graph, iri: URIRef, out: Graph) -> None:
    related = set(source.objects(iri, PROV.wasGeneratedBy))
    related |= set(source.subjects(PROV.used, iri))
    _describe_all(source, related, out)


def _tx(source: Graph, iri: URIRef, out: Graph) -> None:
    outputs = set(source.objects(iri, PROV.generated)) | set(source.objects(iri, PROV.used))
    _describe_all(source, outputs, out)


_RELATED = {"event": _event, "ticket": _ticket, "output": _output, "tx": _tx}


def document_for(source: Graph, iri: str | URIRef) -> Graph:
    """The document a GET on ``iri`` returns; empty if the store knows nothing about it.

    Raises ``ValueError`` for an IRI that is not a canonical project IRI.
    """
    kind, _ = parse_iri(str(iri))
    node = URIRef(str(iri))
    out = new_graph()
    if (node, None, None) not in source:
        return out
    describe(source, node, out)
    if kind in _RELATED:
        _RELATED[kind](source, node, out)
    return out


def is_empty(document: Graph) -> bool:
    """True when :func:`document_for` found nothing (HTTP 404)."""
    return len(document) == 0


__all__ = [
    "ALIASES",
    "DEFAULT_MEDIA_TYPE",
    "JSON_LD",
    "N_TRIPLES",
    "OFFERED",
    "TURTLE",
    "MediaRange",
    "NotAcceptable",
    "Representation",
    "describe",
    "document_for",
    "is_empty",
    "media_type_for",
    "negotiate",
    "parse_accept",
    "render",
    "respond",
]
