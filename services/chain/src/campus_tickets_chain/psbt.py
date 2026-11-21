"""Minimal BIP174 (PSBT version 0) codec and transactions with inputs (CHAIN-07).

Enough to read the PSBTs Bitcoin Core produces, check and complete the ticket
input (witness UTXO, witness script) and hand them back. Unknown fields are kept
byte for byte, so a round trip never loses what another signer added.

Parsing enforces the BIP174 rules on the fields it knows (CHAIN-09), as Bitcoin
Core does: single-byte keys where the type has no key data, 33/65-byte public
keys in partial signature and BIP32 keys, values that parse, a non-witness UTXO
that is the spent transaction, an unsigned transaction in legacy serialization
without scriptSigs or witnesses, no PSBT version other than 0 and no PSBTv2
(BIP370) fields.
"""

from __future__ import annotations

import base64
import hashlib
from dataclasses import dataclass, field

from campus_tickets_chain.tx import TxOut, varint

PSBT_MAGIC = b"psbt\xff"

PSBT_GLOBAL_UNSIGNED_TX = 0x00
PSBT_IN_NON_WITNESS_UTXO = 0x00
PSBT_IN_WITNESS_UTXO = 0x01
PSBT_IN_PARTIAL_SIG = 0x02
PSBT_IN_SIGHASH_TYPE = 0x03
PSBT_IN_WITNESS_SCRIPT = 0x05
PSBT_IN_FINAL_SCRIPTWITNESS = 0x08
PSBT_OUT_WITNESS_SCRIPT = 0x01

PSBT_GLOBAL_XPUB = 0x01
PSBT_GLOBAL_VERSION = 0xFB
PSBT_IN_REDEEM_SCRIPT = 0x04
PSBT_IN_BIP32_DERIVATION = 0x06
PSBT_IN_FINAL_SCRIPTSIG = 0x07
PSBT_OUT_REDEEM_SCRIPT = 0x00
PSBT_OUT_BIP32_DERIVATION = 0x02

# Fields that exist only in PSBT version 2 (BIP370); a version 0 PSBT must not have them.
_V2_GLOBAL = frozenset({0x02, 0x03, 0x04, 0x05, 0x06})
_V2_INPUT = frozenset({0x0E, 0x0F, 0x10, 0x11, 0x12})
_V2_OUTPUT = frozenset({0x03, 0x04})
# Types whose key is the type byte alone.
_BARE_GLOBAL = frozenset({PSBT_GLOBAL_UNSIGNED_TX, PSBT_GLOBAL_VERSION})
_BARE_INPUT = frozenset(
    {
        PSBT_IN_NON_WITNESS_UTXO,
        PSBT_IN_WITNESS_UTXO,
        PSBT_IN_SIGHASH_TYPE,
        PSBT_IN_REDEEM_SCRIPT,
        PSBT_IN_WITNESS_SCRIPT,
        PSBT_IN_FINAL_SCRIPTSIG,
        PSBT_IN_FINAL_SCRIPTWITNESS,
    }
)
_BARE_OUTPUT = frozenset({PSBT_OUT_REDEEM_SCRIPT, PSBT_OUT_WITNESS_SCRIPT})

SEQUENCE_FINAL = 0xFFFFFFFF
SEQUENCE_RBF = 0xFFFFFFFD  # BIP125 opt-in; also enables nLockTime (needed for CLTV)


class PsbtError(ValueError):
    """Malformed PSBT or transaction bytes."""


class _Reader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def read(self, n: int) -> bytes:
        if n < 0 or self.pos + n > len(self.data):
            raise PsbtError("unexpected end of data")
        chunk = self.data[self.pos : self.pos + n]
        self.pos += n
        return chunk

    def int_le(self, n: int) -> int:
        return int.from_bytes(self.read(n), "little")

    def varint(self) -> int:
        first = self.int_le(1)
        if first < 0xFD:
            return first
        size = {0xFD: 2, 0xFE: 4, 0xFF: 8}[first]
        value = self.int_le(size)
        if value < (0xFD if size == 2 else 1 << (8 * size // 2)):
            raise PsbtError("non-canonical compact size")
        return value

    def bytes_(self) -> bytes:
        return self.read(self.varint())

    @property
    def done(self) -> bool:
        return self.pos == len(self.data)


def _var_bytes(data: bytes) -> bytes:
    return varint(len(data)) + data


# --- Transactions ----------------------------------------------------------------


@dataclass(frozen=True)
class OutPoint:
    """``txid`` in display (RPC) byte order, as everywhere else in the project."""

    txid: str
    vout: int

    @classmethod
    def parse(cls, text: str) -> OutPoint:
        txid, _, vout = text.partition(":")
        if len(txid) != 64 or not vout.isdigit():
            raise ValueError(f"outpoint must look like <txid>:<vout>, got {text!r}")
        return cls(txid.lower(), int(vout))

    def serialize(self) -> bytes:
        return bytes.fromhex(self.txid)[::-1] + self.vout.to_bytes(4, "little")

    def __str__(self) -> str:
        return f"{self.txid}:{self.vout}"


@dataclass(frozen=True)
class TxIn:
    prevout: OutPoint
    script_sig: bytes = b""
    sequence: int = SEQUENCE_RBF

    def serialize(self) -> bytes:
        return (
            self.prevout.serialize()
            + _var_bytes(self.script_sig)
            + self.sequence.to_bytes(4, "little")
        )


@dataclass(frozen=True)
class Tx:
    version: int
    inputs: tuple[TxIn, ...]
    outputs: tuple[TxOut, ...]
    locktime: int = 0
    witnesses: tuple[tuple[bytes, ...], ...] = ()

    def serialize(self, *, with_witness: bool = True) -> bytes:
        witness = with_witness and any(self.witnesses)
        parts = [self.version.to_bytes(4, "little")]
        if witness:
            parts.append(b"\x00\x01")
        parts.append(varint(len(self.inputs)))
        parts.extend(txin.serialize() for txin in self.inputs)
        parts.append(varint(len(self.outputs)))
        parts.extend(out.serialize() for out in self.outputs)
        if witness:
            for index in range(len(self.inputs)):
                stack = self.witnesses[index] if index < len(self.witnesses) else ()
                parts.append(varint(len(stack)) + b"".join(_var_bytes(item) for item in stack))
        parts.append(self.locktime.to_bytes(4, "little"))
        return b"".join(parts)

    @property
    def txid(self) -> str:
        return (
            hashlib.sha256(hashlib.sha256(self.serialize(with_witness=False)).digest())
            .digest()[::-1]
            .hex()
        )

    @classmethod
    def parse(cls, data: bytes) -> Tx:
        reader = _Reader(data)
        tx = cls._read(reader)
        if not reader.done:
            raise PsbtError("trailing bytes after transaction")
        return tx

    @classmethod
    def _read(cls, reader: _Reader) -> Tx:
        version = reader.int_le(4)
        count = reader.varint()
        segwit = False
        if count == 0:  # marker 0x00 + flag 0x01, or a tx with no inputs (unfunded)
            if reader.pos < len(reader.data) and reader.data[reader.pos] == 0x01:
                reader.read(1)
                segwit = True
                count = reader.varint()
        inputs = []
        for _ in range(count):
            txid = reader.read(32)[::-1].hex()
            vout = reader.int_le(4)
            script_sig = reader.bytes_()
            sequence = reader.int_le(4)
            inputs.append(TxIn(OutPoint(txid, vout), script_sig, sequence))
        outputs = []
        for _ in range(reader.varint()):
            value = reader.int_le(8)
            outputs.append(TxOut(value, reader.bytes_()))
        witnesses: list[tuple[bytes, ...]] = []
        if segwit:
            for _ in inputs:
                witnesses.append(tuple(reader.bytes_() for _ in range(reader.varint())))
        locktime = reader.int_le(4)
        return cls(version, tuple(inputs), tuple(outputs), locktime, tuple(witnesses))


def parse_txout(data: bytes) -> TxOut:
    reader = _Reader(data)
    value = reader.int_le(8)
    out = TxOut(value, reader.bytes_())
    if not reader.done:
        raise PsbtError("trailing bytes after output")
    return out


# --- PSBT ---------------------------------------------------------------------------

PsbtMap = dict[bytes, bytes]  # key (type byte + key data) -> value, in file order


def _read_map(reader: _Reader) -> PsbtMap:
    entries: PsbtMap = {}
    while True:
        key = reader.bytes_()
        if not key:
            return entries
        if key in entries:
            raise PsbtError(f"duplicate PSBT key {key.hex()}")
        entries[key] = reader.bytes_()


def _write_map(entries: PsbtMap) -> bytes:
    return b"".join(_var_bytes(k) + _var_bytes(v) for k, v in entries.items()) + b"\x00"


# --- BIP174 field rules ----------------------------------------------------------------


def _is_pubkey(data: bytes) -> bool:
    return (len(data) == 33 and data[0] in (2, 3)) or (len(data) == 65 and data[0] == 4)


def _check_derivation(where: str, key: bytes, value: bytes) -> None:
    if not _is_pubkey(key[1:]):
        raise PsbtError(f"{where}: BIP32 derivation key is not a public key")
    if len(value) < 4 or len(value) % 4:
        raise PsbtError(f"{where}: BIP32 derivation must be a fingerprint and 32-bit path")


def _check_bare(where: str, key: bytes, bare: frozenset[int]) -> None:
    if key[0] in bare and len(key) != 1:
        raise PsbtError(f"{where}: key type {key[0]:#04x} takes no key data")


def _check_global(entries: PsbtMap) -> None:
    for key, value in entries.items():
        kind = key[0]
        _check_bare("global", key, _BARE_GLOBAL)
        if kind in _V2_GLOBAL:
            raise PsbtError(f"global: PSBTv2 field {kind:#04x} in a version 0 PSBT")
        if kind == PSBT_GLOBAL_VERSION:
            if len(value) != 4:
                raise PsbtError("global: PSBT version must be 4 bytes")
            if int.from_bytes(value, "little") != 0:
                raise PsbtError("global: only PSBT version 0 is supported")
        elif kind == PSBT_GLOBAL_XPUB:
            if len(key) != 79:
                raise PsbtError("global: an xpub key must be 78 bytes")
            if len(value) < 4 or len(value) % 4:
                raise PsbtError("global: xpub origin must be a fingerprint and 32-bit path")


def _check_input(index: int, entries: PsbtMap, txin: TxIn) -> None:
    where = f"input {index}"
    for key, value in entries.items():
        kind = key[0]
        _check_bare(where, key, _BARE_INPUT)
        if kind in _V2_INPUT:
            raise PsbtError(f"{where}: PSBTv2 field {kind:#04x} in a version 0 PSBT")
        if kind == PSBT_IN_NON_WITNESS_UTXO:
            prev = Tx.parse(value)
            if prev.txid != txin.prevout.txid or txin.prevout.vout >= len(prev.outputs):
                raise PsbtError(f"{where}: non-witness UTXO is not the spent transaction")
        elif kind == PSBT_IN_WITNESS_UTXO:
            parse_txout(value)
        elif kind == PSBT_IN_PARTIAL_SIG:
            if not _is_pubkey(key[1:]):
                raise PsbtError(f"{where}: partial signature key is not a public key")
            if not value:
                raise PsbtError(f"{where}: empty partial signature")
        elif kind == PSBT_IN_SIGHASH_TYPE:
            if len(value) != 4:
                raise PsbtError(f"{where}: sighash type must be 4 bytes")
        elif kind == PSBT_IN_BIP32_DERIVATION:
            _check_derivation(where, key, value)
        elif kind == PSBT_IN_FINAL_SCRIPTWITNESS:
            _check_witness_stack(where, value)


def _check_witness_stack(where: str, value: bytes) -> None:
    reader = _Reader(value)
    for _ in range(reader.varint()):
        reader.bytes_()
    if not reader.done:
        raise PsbtError(f"{where}: trailing bytes after the final witness")


def _check_output(index: int, entries: PsbtMap) -> None:
    where = f"output {index}"
    for key, value in entries.items():
        kind = key[0]
        _check_bare(where, key, _BARE_OUTPUT)
        if kind in _V2_OUTPUT:
            raise PsbtError(f"{where}: PSBTv2 field {kind:#04x} in a version 0 PSBT")
        if kind == PSBT_OUT_BIP32_DERIVATION:
            _check_derivation(where, key, value)


@dataclass
class Psbt:
    tx: Tx
    global_map: PsbtMap = field(default_factory=dict)  # fields other than the unsigned tx
    inputs: list[PsbtMap] = field(default_factory=list)
    outputs: list[PsbtMap] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.inputs:
            self.inputs = [{} for _ in self.tx.inputs]
        if not self.outputs:
            self.outputs = [{} for _ in self.tx.outputs]
        if len(self.inputs) != len(self.tx.inputs) or len(self.outputs) != len(self.tx.outputs):
            raise PsbtError("PSBT maps do not match the transaction's inputs/outputs")
        if any(txin.script_sig for txin in self.tx.inputs) or any(self.tx.witnesses):
            raise PsbtError("the PSBT's transaction must be unsigned")

    # Encoding ---------------------------------------------------------------------

    @classmethod
    def from_bytes(cls, data: bytes) -> Psbt:
        if not data.startswith(PSBT_MAGIC):
            raise PsbtError("not a PSBT (bad magic)")
        reader = _Reader(data)
        reader.read(len(PSBT_MAGIC))
        global_map = _read_map(reader)
        raw_tx = global_map.pop(bytes([PSBT_GLOBAL_UNSIGNED_TX]), None)
        if raw_tx is None:
            raise PsbtError("PSBT has no unsigned transaction")
        tx = Tx.parse(raw_tx)
        if tx.witnesses:
            raise PsbtError("the unsigned transaction must use the legacy serialization")
        inputs = [_read_map(reader) for _ in tx.inputs]
        outputs = [_read_map(reader) for _ in tx.outputs]
        if not reader.done:
            raise PsbtError("trailing bytes after PSBT")
        _check_global(global_map)
        for index, entries in enumerate(inputs):
            _check_input(index, entries, tx.inputs[index])
        for index, entries in enumerate(outputs):
            _check_output(index, entries)
        return cls(tx, global_map, inputs, outputs)

    @classmethod
    def from_base64(cls, text: str) -> Psbt:
        try:
            data = base64.b64decode(text, validate=True)
        except ValueError as exc:
            raise PsbtError("PSBT is not valid base64") from exc
        return cls.from_bytes(data)

    def serialize(self) -> bytes:
        unsigned = {bytes([PSBT_GLOBAL_UNSIGNED_TX]): self.tx.serialize(with_witness=False)}
        return (
            PSBT_MAGIC
            + _write_map({**unsigned, **self.global_map})
            + b"".join(_write_map(m) for m in self.inputs)
            + b"".join(_write_map(m) for m in self.outputs)
        )

    def to_base64(self) -> str:
        return base64.b64encode(self.serialize()).decode()

    # Fields -------------------------------------------------------------------------

    def input_index(self, outpoint: OutPoint | str) -> int | None:
        target = outpoint if isinstance(outpoint, OutPoint) else OutPoint.parse(outpoint)
        found = [i for i, txin in enumerate(self.tx.inputs) if txin.prevout == target]
        if len(found) > 1:
            raise PsbtError(f"{target} is spent more than once")
        return found[0] if found else None

    def witness_utxo(self, index: int) -> TxOut | None:
        value = self.inputs[index].get(bytes([PSBT_IN_WITNESS_UTXO]))
        return parse_txout(value) if value is not None else None

    def set_witness_utxo(self, index: int, out: TxOut) -> None:
        self.inputs[index][bytes([PSBT_IN_WITNESS_UTXO])] = out.serialize()

    def input_witness_script(self, index: int) -> bytes | None:
        return self.inputs[index].get(bytes([PSBT_IN_WITNESS_SCRIPT]))

    def set_input_witness_script(self, index: int, script: bytes) -> None:
        self.inputs[index][bytes([PSBT_IN_WITNESS_SCRIPT])] = script

    def output_witness_script(self, index: int) -> bytes | None:
        return self.outputs[index].get(bytes([PSBT_OUT_WITNESS_SCRIPT]))

    def set_output_witness_script(self, index: int, script: bytes) -> None:
        self.outputs[index][bytes([PSBT_OUT_WITNESS_SCRIPT])] = script

    def fee(self) -> int | None:
        """Inputs minus outputs, if every input's witness UTXO is known."""
        values = [self.witness_utxo(i) for i in range(len(self.inputs))]
        if any(value is None for value in values):
            return None
        return sum(v.value for v in values) - sum(o.value for o in self.tx.outputs)
