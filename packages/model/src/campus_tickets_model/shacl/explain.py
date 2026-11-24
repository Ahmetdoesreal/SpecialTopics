"""Readable violation messages (MODEL-05).

A shape's ``sh:message`` describes the whole property ("capacity must be one
integer between 1 and 300"); ``explain`` says what is wrong with *this* value,
in Turkish or English, using the property shape's ``sh:name`` for the field and
the constraint's own parameter:

    Kapasite en çok 300 olabilir; 301 verildi.
    Capacity can be at most 300; got 301.

SPARQL rules (status vs holder, resale cap, one check-in…) have no generic
wording: their own ``sh:message`` in the language is used. Unknown components
fall back to the shape's message, so every violation has a text.
"""

from __future__ import annotations

from rdflib import Literal, Node, URIRef
from rdflib.namespace import SH, XSD

from campus_tickets_model.shacl import Violation, _shapes

LANGS = ("tr", "en")

_TYPES = {
    str(XSD.string): ("metin", "text"),
    str(XSD.integer): ("tam sayı", "an integer"),
    str(XSD.decimal): ("ondalık sayı", "a decimal"),
    str(XSD.dateTime): ("tarih-saat", "a date-time"),
    str(XSD.anyURI): ("adres", "a URI"),
}

# component -> (parameter predicate, tr template, en template). {field} is the
# property's name, {param} the constraint's value, {value} the offending value.
_TEMPLATES: dict[str, tuple[URIRef | None, str, str]] = {
    "MinCountConstraintComponent": (None, "{Field} eksik.", "{Field} is missing."),
    "MaxCountConstraintComponent": (
        SH.maxCount,
        "{Field} en çok {param} kez verilebilir.",
        "{Field} may be given at most {param} time(s).",
    ),
    "DatatypeConstraintComponent": (
        SH.datatype,
        "{Field} {param} olmalı; “{value}” verildi.",
        "{Field} must be {param}; got “{value}”.",
    ),
    "MinInclusiveConstraintComponent": (
        SH.minInclusive,
        "{Field} en az {param} olabilir; {value} verildi.",
        "{Field} must be at least {param}; got {value}.",
    ),
    "MaxInclusiveConstraintComponent": (
        SH.maxInclusive,
        "{Field} en çok {param} olabilir; {value} verildi.",
        "{Field} can be at most {param}; got {value}.",
    ),
    "MinLengthConstraintComponent": (
        SH.minLength,
        "{Field} en az {param} karakter olmalı.",
        "{Field} must have at least {param} character(s).",
    ),
    "MaxLengthConstraintComponent": (
        SH.maxLength,
        "{Field} en çok {param} karakter olabilir.",
        "{Field} can have at most {param} characters.",
    ),
    "PatternConstraintComponent": (
        SH.pattern,
        "{Field} biçimi geçersiz: “{value}”.",
        "{Field} has an invalid format: “{value}”.",
    ),
    "InConstraintComponent": (
        SH["in"],
        "{Field} şunlardan biri olmalı: {param}; “{value}” verildi.",
        "{Field} must be one of {param}; got “{value}”.",
    ),
    "ClassConstraintComponent": (
        SH["class"],
        "{Field} bir {param} olmalı.",
        "{Field} must be a {param}.",
    ),
    "NodeKindConstraintComponent": (
        SH.nodeKind,
        "{Field} geçersiz türde bir değer: “{value}”.",
        "{Field} has a value of the wrong kind: “{value}”.",
    ),
    "LessThanConstraintComponent": (
        SH.lessThan,
        "{Field}, {param} değerinden önce (küçük) olmalı.",
        "{Field} must be before (less than) {param}.",
    ),
    "LessThanOrEqualsConstraintComponent": (
        SH.lessThanOrEquals,
        "{Field}, {param} değerini aşamaz.",
        "{Field} cannot exceed {param}.",
    ),
}


def _local(node: Node) -> str:
    return str(node).rsplit("#", 1)[-1].rsplit("/", 1)[-1]


def field_name(shape: str | None, lang: str = "tr", fallback: str | None = None) -> str:
    """The property shape's ``sh:name`` in ``lang`` (MODEL-05 labels)."""
    if shape:
        names = {
            (n.language or ""): str(n)
            for n in _shapes().objects(URIRef(shape), SH.name)
            if isinstance(n, Literal)
        }
        if names.get(lang):
            return names[lang]
    return _local(fallback) if fallback else ("değer" if lang == "tr" else "value")


def _param_text(predicate: URIRef, value: Node, lang: str) -> str:
    graph = _shapes()
    if predicate == SH.datatype:
        tr, en = _TYPES.get(str(value), (_local(value), _local(value)))
        return tr if lang == "tr" else en
    if predicate == SH["in"]:
        items, node = [], value
        while node is not None and node != URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#nil"):
            first = graph.value(node, URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#first"))
            if first is None:
                break
            items.append(_local(first))
            node = graph.value(node, URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#rest"))
        return ", ".join(items)
    if predicate in (SH.lessThan, SH.lessThanOrEquals):
        # Another property of the same node: name it like a field if a shape labels it.
        for shape in graph.subjects(SH.path, value):
            return field_name(str(shape), lang, str(value))
        return _local(value)
    if isinstance(value, URIRef):
        return _local(value)
    return str(value)


def explain(violation: Violation, lang: str = "tr") -> str:
    """One readable sentence for ``violation`` in ``lang`` ("tr" or "en")."""
    if lang not in LANGS:
        raise ValueError(f"lang must be one of {LANGS}")
    template = _TEMPLATES.get(violation.component or "")
    if template is None or not violation.source_shape:
        return violation.message_in(lang)
    predicate, tr, en = template
    field = field_name(violation.source_shape, lang, violation.path)
    param = ""
    if predicate is not None:
        value = _shapes().value(URIRef(violation.source_shape), predicate)
        if value is None:
            return violation.message_in(lang)
        param = _param_text(predicate, value, lang)
    value = violation.value if violation.value is not None else ""
    if value.startswith(("http://", "https://", "file:", "urn:")):
        value = _local(URIRef(value))
    if len(value) > 80:
        value = value[:77] + "…"
    text = tr if lang == "tr" else en
    return text.format(field=field, Field=field[:1].upper() + field[1:], param=param, value=value)


def explain_all(violations, lang: str = "tr") -> list[str]:
    """``explain`` for each violation, in order, without repeating a sentence."""
    seen: list[str] = []
    for violation in violations:
        text = explain(violation, lang)
        if text not in seen:
            seen.append(text)
    return seen
