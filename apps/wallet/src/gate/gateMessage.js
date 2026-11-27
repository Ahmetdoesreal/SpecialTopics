// Gate message format v1 (contracts/gate-message-v1.md), wallet side:
// read the gate's challenge, sign it with the holder key, build the response.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { deriveHolderKey } from "../keys/keys.js";

export const GATE_TAG = "campus-tickets/gate/v1";
/** The message format this wallet signs (section 1: `v`). */
export const MESSAGE_VERSION = 1;
/** Section 1: `expires_at - issued_at` is at most 120 seconds. */
export const MAX_CHALLENGE_SECONDS = 120;
/**
 * A challenge issued this far in the future of the phone's clock means the
 * clock is wrong (or the QR is forged); signing it would give a response the
 * gate rejects anyway, so the wallet says what is wrong instead.
 */
export const MAX_CLOCK_SKEW_SECONDS = 300;
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const OUTPOINT = /^[0-9a-f]{64}:[0-9]{1,10}$/;
const NONCE = /^[0-9a-f]{64}$/;
const MESSAGE_FIELDS = ["event_id", "gate_id", "ticket_id", "outpoint", "nonce", "issued_at", "expires_at"];
const CHALLENGE_KEYS = ["v", "type", "event_id", "gate_id", "nonce", "issued_at", "expires_at"];
const RESPONSE_KEYS = [...CHALLENGE_KEYS, "ticket_id", "outpoint", "pubkey", "sig"];
const PUBKEY = /^0[23][0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;

const isUnixSeconds = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Read a scanned QR as a gate challenge. Checks the shape only (any integer
 * `v`, so a newer gate is reported as such); `checkChallenge` applies the
 * version and time rules (WALLET-08).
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
    Number.isSafeInteger(value.v) &&
    value.type === "gate-challenge" &&
    SLUG.test(value.event_id) &&
    SLUG.test(value.gate_id) &&
    NONCE.test(value.nonce) &&
    isUnixSeconds(value.issued_at) &&
    isUnixSeconds(value.expires_at);
  return shaped ? { ok: true, challenge: value } : { ok: false, reason: "not_challenge" };
}

/**
 * Version and time rules of a parsed challenge at `nowSeconds` (the phone's
 * Unix time), in the gate's order (section 6): version, then the window, then
 * expiry. Returns { ok: true } or { ok: false, reason } with reason
 * "unsupported_version" | "invalid_window" | "challenge_expired" | "clock_skew".
 */
export function checkChallenge(challenge, nowSeconds) {
  if (challenge.v !== MESSAGE_VERSION) return { ok: false, reason: "unsupported_version" };
  const lifetime = challenge.expires_at - challenge.issued_at;
  if (lifetime <= 0 || lifetime > MAX_CHALLENGE_SECONDS) return { ok: false, reason: "invalid_window" };
  if (nowSeconds > challenge.expires_at) return { ok: false, reason: "challenge_expired" };
  if (challenge.issued_at > nowSeconds + MAX_CLOCK_SKEW_SECONDS) return { ok: false, reason: "clock_skew" };
  return { ok: true };
}

/** parseChallenge + checkChallenge: the one call the scanner needs. */
export function readChallenge(text, nowSeconds) {
  const parsed = parseChallenge(text);
  if (!parsed.ok) return parsed;
  const checked = checkChallenge(parsed.challenge, nowSeconds);
  return checked.ok ? parsed : { ok: false, reason: checked.reason, challenge: parsed.challenge };
}

/** Seconds a challenge is still good for at `nowSeconds` (0 once expired). */
export function secondsLeft(challenge, nowSeconds) {
  return Math.max(0, challenge.expires_at - nowSeconds);
}

/** Thrown when the wallet refuses to sign a challenge. */
export class ChallengeError extends Error {
  constructor(reason) {
    super(`gate challenge refused: ${reason}`);
    this.name = "ChallengeError";
    this.reason = reason;
  }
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

/**
 * The checks the gate makes on an answer without its own state (section 6,
 * steps 1, 2 and 6): version, shape, low-S signature over the tagged digest by
 * the answer's own key. Same reasons as the API: { ok: true } or { ok: false,
 * reason: "unsupported_version" | "malformed" | "bad_signature" } (WALLET-09).
 */
export function verifyGateResponse(response) {
  if (response === null || typeof response !== "object" || Array.isArray(response)) {
    return { ok: false, reason: "malformed" };
  }
  if (response.v !== MESSAGE_VERSION) return { ok: false, reason: "unsupported_version" };
  const shaped =
    Object.keys(response).length === RESPONSE_KEYS.length &&
    RESPONSE_KEYS.every((key) => key in response) &&
    response.type === "gate-response" &&
    SLUG.test(response.event_id) &&
    SLUG.test(response.gate_id) &&
    OUTPOINT.test(response.ticket_id) &&
    OUTPOINT.test(response.outpoint) &&
    NONCE.test(response.nonce) &&
    isUnixSeconds(response.issued_at) &&
    isUnixSeconds(response.expires_at) &&
    PUBKEY.test(response.pubkey) &&
    SIG.test(response.sig);
  if (!shaped) return { ok: false, reason: "malformed" };
  let valid = false;
  try {
    valid = secp256k1.verify(hexToBytes(response.sig), messageDigest(response), hexToBytes(response.pubkey), {
      prehash: false,
      lowS: true,
      format: "compact",
    });
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: "bad_signature" };
}

/**
 * Load the holder key from the wallet store just for one signature, then wipe it.
 * The challenge is checked first (version, window, expiry at `now`): the key is
 * never loaded for a challenge the gate would refuse.
 */
export async function signWithWallet(store, challenge, ticket, { now = Date.now } = {}) {
  const checked = checkChallenge(challenge, Math.floor(now() / 1000));
  if (!checked.ok) throw new ChallengeError(checked.reason);
  const record = await store.load();
  if (!record) throw new Error("no wallet on this device");
  const { privateKey, publicKey } = await deriveHolderKey(record.mnemonic, { path: record.path });
  try {
    if (publicKey !== record.publicKey) throw new Error("stored wallet key does not match its phrase");
    const response = signGateResponse(challenge, ticket, privateKey);
    // WALLET-09: never show an answer the gate would refuse for its form or signature.
    if (!verifyGateResponse(response).ok) throw new ChallengeError("sign_failed");
    return response;
  } finally {
    privateKey.fill(0);
  }
}
