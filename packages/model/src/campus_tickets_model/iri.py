"""Stable IRIs (MODEL-06).

A ticket's IRI comes from its **mint outpoint** and never changes, however many
times the ticket moves: ``/ticket/{txid}:{vout}``. Every on-chain output that
holds the ticket over time gets its own IRI (``/output/{txid}:{vout}``), and every
transaction that creates or moves outputs is an activity (``/tx/{txid}``).

All functions canonicalize their input (lower-case txid, decimal vout without
leading zeros), so one outpoint always yields exactly one IRI.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from rdflib import URIRef

from campus_tickets_model.jsonld import BASE_IRI

MAX_VOUT = 2**32 - 1
_TXID = re.compile(r"^[0-9a-fA-F]{64}$")
_VOUT = re.compile(r"^[0-9]{1,10}$")
_SLUG = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PUBKEY = re.compile(r"^0[23][0-9a-f]{64}$")


@dataclass(frozen=True, order=True)
class Outpoint:
    txid: str
    vout: int

    def __post_init__(self) -> None:
        if not isinstance(self.txid, str) or not _TXID.match(self.txid):
            raise ValueError(f"txid must be 64 hex characters, got {self.txid!r}")
        if isinstance(self.vout, bool) or not isinstance(self.vout, int):
            raise ValueError(f"vout must be an integer, got {self.vout!r}")
        if not 0 <= self.vout <= MAX_VOUT:
            raise ValueError(f"vout must be in [0, {MAX_VOUT}], got {self.vout}")
        object.__setattr__(self, "txid", self.txid.lower())

    @classmethod
    def parse(cls, text: str) -> Outpoint:
        """Parse ``txid:vout`` (the contracts' Outpoint format)."""
        txid, sep, vout = text.partition(":") if isinstance(text, str) else ("", "", "")
        if not sep or not _VOUT.match(vout):
            raise ValueError(f"outpoint must look like <txid>:<vout>, got {text!r}")
        return cls(txid, int(vout))

    def __str__(self) -> str:
        return f"{self.txid}:{self.vout}"


def _outpoint(value: Outpoint | str) -> Outpoint:
    return value if isinstance(value, Outpoint) else Outpoint.parse(value)


def _iri(kind: str, key: str) -> URIRef:
    return URIRef(f"{BASE_IRI}{kind}/{key}")


def event_iri(event_id: str) -> URIRef:
    if not isinstance(event_id, str) or not _SLUG.match(event_id):
        raise ValueError(f"event id must match {_SLUG.pattern}, got {event_id!r}")
    return _iri("event", event_id)


def offer_iri(event_id: str) -> URIRef:
    return URIRef(f"{event_iri(event_id)}/offer")


def ticket_iri(mint_outpoint: Outpoint | str) -> URIRef:
    """The ticket's lifelong IRI, from the outpoint it was minted at."""
    return _iri("ticket", str(_outpoint(mint_outpoint)))


def output_iri(outpoint: Outpoint | str) -> URIRef:
    """One on-chain output holding a ticket (the mint output or a later one)."""
    return _iri("output", str(_outpoint(outpoint)))


def tx_iri(txid: str) -> URIRef:
    """A mint or transfer transaction, modelled as a prov:Activity."""
    return _iri("tx", Outpoint(txid, 0).txid)


def key_iri(pubkey: str) -> URIRef:
    """A holder key as a prov:Agent (a public key, no personal data)."""
    if not isinstance(pubkey, str) or not _PUBKEY.match(pubkey):
        raise ValueError(f"pubkey must be 33-byte compressed hex, got {pubkey!r}")
    return _iri("key", pubkey)


_KINDS = ("event", "ticket", "output", "tx", "key")


def parse_iri(iri: str) -> tuple[str, str]:
    """Split a project IRI into (kind, key), e.g. ("ticket", "<txid>:<vout>")."""
    text = str(iri)
    if not text.startswith(BASE_IRI):
        raise ValueError(f"not a project IRI: {text!r}")
    kind, sep, key = text[len(BASE_IRI) :].partition("/")
    if not sep or kind not in _KINDS or not key:
        raise ValueError(f"unknown IRI kind: {text!r}")
    canonical = {
        "event": lambda k: event_iri(k),
        "ticket": ticket_iri,
        "output": output_iri,
        "tx": tx_iri,
        "key": key_iri,
    }[kind](key)
    if str(canonical) != text:
        raise ValueError(f"non-canonical IRI: {text!r} (expected {canonical})")
    return kind, key


def mint_outpoint_of(ticket: str) -> Outpoint:
    """The mint outpoint encoded in a ticket IRI."""
    kind, key = parse_iri(ticket)
    if kind != "ticket":
        raise ValueError(f"not a ticket IRI: {ticket!r}")
    return Outpoint.parse(key)
