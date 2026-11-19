"""The club's signature on a ticket input (CHAIN-08).

A ticket output is locked 2-of-2 to the holder and the club (CHAIN-01). Bitcoin
Core signs the club's P2WPKH coins (mint outputs, fee inputs) but not this
custom P2WSH script, even with the key's BIP32 path in the PSBT. So the club's
co-signature is made here, with libsecp256k1 (``coincurve``: constant-time,
RFC 6979 nonces, low-S), over the BIP143 digest ``ticket_sighash`` gives.

The key is the one behind ``CLUB_PUBKEY``. :meth:`ClubSigner.from_wallet` reads
it from the club wallet (``listdescriptors true``, then BIP32 derivation along
the key's ``hdkeypath``), so the wallet stays the only place the key is kept;
:meth:`ClubSigner.from_secret` takes it directly (tests, a hardware-free signet
demo). Either way the derived public key must equal the club public key.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from typing import Protocol

from coincurve import PrivateKey, PublicKey

from campus_tickets_chain.bech32 import encode_segwit_v0
from campus_tickets_chain.sighash import check_signature
from campus_tickets_chain.tx import hash160

_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_HARDENED = 0x80000000
_PRIVATE_VERSIONS = {bytes.fromhex("04358394"), bytes.fromhex("0488ade4")}  # tprv, xprv
# Core writes private descriptors as wpkh(<master xprv>/84h/1h/0h/0/*); one with a key
# origin, wpkh([fp/84h/1h/0h]<account xprv>/0/*), is read too.
_DESCRIPTOR = re.compile(
    r"^wpkh\((?:\[(?P<fp>[0-9a-f]{8})(?P<origin>(?:/\d+[h']?)*)\])?"
    r"(?P<xprv>[1-9A-HJ-NP-Za-km-z]+)(?P<rest>(?:/\d+[h']?)*)/\*\)"
)


class Rpc(Protocol):
    def call(self, method: str, *params): ...


class SignerError(RuntimeError):
    """The club key cannot be found or does not match the club public key."""


def _b58check_decode(text: str) -> bytes:
    number = 0
    for char in text:
        index = _B58.find(char)
        if index < 0:
            raise SignerError("not base58")
        number = number * 58 + index
    raw = number.to_bytes((number.bit_length() + 7) // 8, "big")
    raw = b"\x00" * (len(text) - len(text.lstrip("1"))) + raw
    payload, checksum = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4] != checksum:
        raise SignerError("bad base58 checksum")
    return payload


def _path(text: str) -> list[int]:
    steps = []
    for part in filter(None, text.split("/")):
        if part == "m":
            continue
        hardened = part[-1] in "h'"
        steps.append(int(part.rstrip("h'")) + (_HARDENED if hardened else 0))
    return steps


def master_fingerprint(xprv: str) -> str:
    """First 4 bytes of hash160 of the extended key's public key (BIP32 fingerprint)."""
    key = _b58check_decode(xprv)[46:78]
    return hash160(PrivateKey(key).public_key.format(compressed=True))[:4].hex()


def derive_private_key(xprv: str, path: list[int]) -> bytes:
    """BIP32 CKDpriv from an extended private key along ``path``; returns the 32-byte key."""
    data = _b58check_decode(xprv)
    if len(data) != 78 or data[:4] not in _PRIVATE_VERSIONS or data[45] != 0:
        raise SignerError("not an extended private key")
    chain_code, key = data[13:45], data[46:78]
    for index in path:
        if index & _HARDENED:
            material = b"\x00" + key
        else:
            material = PrivateKey(key).public_key.format(compressed=True)
        digest = hmac.new(chain_code, material + index.to_bytes(4, "big"), hashlib.sha512).digest()
        key = PrivateKey(key).add(digest[:32]).secret
        chain_code = digest[32:]
    return key


def verify_signature(pubkey: bytes, digest: bytes, sig: bytes) -> bool:
    """True if ``sig`` (DER + sighash byte, as in a witness) signs ``digest`` for ``pubkey``."""
    try:
        check_signature(sig)
        return PublicKey(pubkey).verify(sig[:-1], digest, hasher=None)
    except (ValueError, TypeError):
        return False


class ClubSigner:
    """Signs BIP143 digests with the club key."""

    def __init__(self, secret: bytes, *, expected_pubkey: str | bytes | None = None) -> None:
        self._key = PrivateKey(secret)
        self.pubkey = self._key.public_key.format(compressed=True)
        if expected_pubkey is not None:
            expected = (
                bytes.fromhex(expected_pubkey)
                if isinstance(expected_pubkey, str)
                else expected_pubkey
            )
            if expected != self.pubkey:
                raise SignerError("the club key does not belong to the club public key")

    def __repr__(self) -> str:  # never print the secret
        return f"ClubSigner(pubkey={self.pubkey.hex()})"

    @classmethod
    def from_secret(cls, secret_hex: str, *, expected_pubkey: str | None = None) -> ClubSigner:
        try:
            secret = bytes.fromhex(secret_hex)
        except ValueError:
            raise SignerError("club secret must be 32 bytes of hex") from None
        if len(secret) != 32:
            raise SignerError("club secret must be 32 bytes of hex")
        return cls(secret, expected_pubkey=expected_pubkey)

    @classmethod
    def from_wallet(cls, wallet: Rpc, club_pubkey: str, *, network: str) -> ClubSigner:
        """Derive the club key from the wallet's private descriptors along its hdkeypath."""
        pubkey = bytes.fromhex(club_pubkey)
        address = encode_segwit_v0(network, hash160(pubkey))
        info = wallet.call("getaddressinfo", address)
        if not info.get("ismine") or not info.get("hdkeypath"):
            raise SignerError("the club public key is not an HD key of this wallet")
        fingerprint, path = info.get("hdmasterfingerprint"), _path(info["hdkeypath"])
        descriptors = wallet.call("listdescriptors", True)["descriptors"]
        for entry in descriptors:
            match = _DESCRIPTOR.match(entry["desc"])
            if not match:
                continue
            origin = _path(match["origin"] or "")
            if (match["fp"] or master_fingerprint(match["xprv"])) != fingerprint:
                continue
            prefix = origin + _path(match["rest"])
            if path[: len(prefix)] != prefix or len(path) != len(prefix) + 1:
                continue
            secret = derive_private_key(match["xprv"], path[len(origin) :])
            return cls(secret, expected_pubkey=pubkey)
        raise SignerError("no private descriptor of this wallet derives the club key")

    def sign(self, digest: bytes) -> bytes:
        """Low-S DER signature over a 32-byte digest, with SIGHASH_ALL appended."""
        if len(digest) != 32:
            raise ValueError("digest must be 32 bytes")
        return check_signature(self._key.sign(digest, hasher=None) + b"\x01")
