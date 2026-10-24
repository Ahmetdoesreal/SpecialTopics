// Gate message format v1 (contracts/gate-message-v1.md), wallet side:
// read the gate's challenge, sign it with the holder key, build the response.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { deriveHolderKey } from "../keys/keys.js";

export const GATE_TAG = "campus-tickets/gate/v1";
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const OUTPOINT = /^[0-9a-f]{64}:[0-9]{1,10}$/;
const NONCE = /^[0-9a-f]{64}$/;
const MESSAGE_FIELDS = ["event_id", "gate_id", "ticket_id", "outpoint", "nonce", "issued_at", "expires_at"];
const CHALLENGE_KEYS = ["v", "type", "event_id", "gate_id", "nonce", "issued_at", "expires_at"];

const isUnixSeconds = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Read a scanned QR as a gate challenge. Checks the shape only; version and
 * expiry rules are applied in WALLET-08.
 * Returns { ok: true, challenge } or { ok: false, reason: "not_json" | "not_challenge" }.
 */
export function parseChallenge(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  const shaped =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === CHALLENGE_KEYS.length &&
    CHALLENGE_KEYS.every((key) => key in value) &&
    value.type === "gate-challenge" &&
    SLUG.test(value.event_id) &&
    SLUG.test(value.gate_id) &&
    NONCE.test(value.nonce) &&
    isUnixSeconds(value.issued_at) &&
    isUnixSeconds(value.expires_at);
  return shaped ? { ok: true, challenge: value } : { ok: false, reason: "not_challenge" };
}

/** The exact UTF-8 bytes that are signed (section 2 of the format). */
export function buildMessage(fields) {
  return utf8ToBytes(["version=1", ...MESSAGE_FIELDS.map((key) => `${key}=${fields[key]}`)].join("\n"));
}

function taggedHash(tag, message) {
  const tagHash = sha256(utf8ToBytes(tag));
  return sha256(concatBytes(tagHash, tagHash, message));
}

/** SHA256(SHA256(tag) || SHA256(tag) || message): never a Bitcoin sighash. */
export function messageDigest(fields) {
  return taggedHash(GATE_TAG, buildMessage(fields));
}

/**
 * Sign `challenge` for `ticket` ({ id, outpoint }) with a 32-byte private key.
 * Deterministic (RFC 6979) low-S ECDSA over the tagged digest, compact r||s hex.
 */
export function signGateResponse(challenge, ticket, privateKey) {
  if (!OUTPOINT.test(ticket.id) || !OUTPOINT.test(ticket.outpoint)) {
    throw new Error("ticket id and outpoint must be <txid>:<vout>");
  }
  const fields = {
    event_id: challenge.event_id,
    gate_id: challenge.gate_id,
    ticket_id: ticket.id,
    outpoint: ticket.outpoint,
    nonce: challenge.nonce,
    issued_at: challenge.issued_at,
    expires_at: challenge.expires_at,
  };
  // prehash: false -- the digest is already the tagged hash; lowS is the default.
  const signature = secp256k1.sign(messageDigest(fields), privateKey, { prehash: false, lowS: true });
  return {
    v: 1,
    type: "gate-response",
    ...fields,
    pubkey: bytesToHex(secp256k1.getPublicKey(privateKey, true)),
    sig: bytesToHex(signature),
  };
}

/** Load the holder key from the wallet store just for one signature, then wipe it. */
export async function signWithWallet(store, challenge, ticket) {
  const record = await store.load();
  if (!record) throw new Error("no wallet on this device");
  const { privateKey, publicKey } = await deriveHolderKey(record.mnemonic, { path: record.path });
  try {
    if (publicKey !== record.publicKey) throw new Error("stored wallet key does not match its phrase");
    return signGateResponse(challenge, ticket, privateKey);
  } finally {
    privateKey.fill(0);
  }
}
