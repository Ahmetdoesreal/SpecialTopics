// Offline gate verification (GATE-08): the checks of contracts/gate-message-v1.md
// section 6, run in the browser against the downloaded ticket list (GATE-07)
// and the gate's own record of used tickets and nonces.
//
// The signature is ECDSA secp256k1 over the tagged SHA256 of the message lines,
// 64-byte compact r||s, low-S only (noble rejects high-S with lowS: true).
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const TAG = "campus-tickets/gate/v1";
export const MAX_CHALLENGE_SECONDS = 120;
const FIELDS = ["event_id", "gate_id", "ticket_id", "outpoint", "nonce", "issued_at", "expires_at"];
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const OUTPOINT = /^[0-9a-f]{64}:[0-9]{1,10}$/;
const NONCE = /^[0-9a-f]{64}$/;
const PUBKEY = /^0[23][0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const RESPONSE_KEYS = new Set(["v", "type", "pubkey", "sig", ...FIELDS]);

const isSeconds = (n) => Number.isSafeInteger(n) && n >= 0;

/** The signed bytes: "version=1" and the fields, joined by LF, no trailing LF. */
export function buildMessage(fields) {
  return utf8ToBytes(["version=1", ...FIELDS.map((f) => `${f}=${fields[f]}`)].join("\n"));
}

export function messageDigest(fields) {
  const tag = sha256(utf8ToBytes(TAG));
  return sha256(concatBytes(tag, tag, buildMessage(fields)));
}

/** "malformed" checks: the schema of a gate-response, field by field. */
export function isWellFormed(r) {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return false;
  if (Object.keys(r).some((k) => !RESPONSE_KEYS.has(k))) return false;
  return (
    r.type === "gate-response" &&
    SLUG.test(r.event_id ?? "") &&
    SLUG.test(r.gate_id ?? "") &&
    OUTPOINT.test(r.ticket_id ?? "") &&
    OUTPOINT.test(r.outpoint ?? "") &&
    NONCE.test(r.nonce ?? "") &&
    isSeconds(r.issued_at) &&
    isSeconds(r.expires_at) &&
    PUBKEY.test(r.pubkey ?? "") &&
    SIG.test(r.sig ?? "")
  );
}

export function verifySignature(r) {
  try {
    return secp256k1.verify(hexToBytes(r.sig), messageDigest(r), hexToBytes(r.pubkey), {
      prehash: false,
      lowS: true,
      format: "compact",
    });
  } catch {
    return false;
  }
}

/** A challenge made by this gate while the API is out of reach. */
export function createLocalChallenge({ eventId, gateId }, nowMs, { lifetime = 60, random } = {}) {
  const bytes = random ? random(32) : globalThis.crypto.getRandomValues(new Uint8Array(32));
  const issued = Math.floor(nowMs / 1000);
  return {
    v: 1,
    type: "gate-challenge",
    event_id: eventId,
    gate_id: gateId,
    nonce: bytesToHex(bytes),
    issued_at: issued,
    expires_at: issued + lifetime,
  };
}

/**
 * Verify `response` offline. `challenge` is the one on screen, `store` the
 * gate's ticket store (getTicket, consumeNonce, markUsed). Returns the API's
 * verdict shape: { result: "accepted", ticket_id, first_checkin_at } or
 * { result: "rejected", reason, ticket_id?, first_checkin_at? }, plus offline: true.
 *
 * Order (section 6): version, schema, time, nonce, holder, signature, used.
 * The nonce is burned before the holder and signature checks, as on the API, so
 * a failed attempt cannot be retried with the same challenge.
 */
export async function verifyOffline(response, { challenge, store, nowMs, gateId }) {
  const reject = (reason, extra = {}) => ({ result: "rejected", reason, offline: true, ...extra });
  if (response?.v !== 1) return reject("unsupported_version");
  if (!isWellFormed(response)) return reject("malformed");
  const now = Math.floor(nowMs / 1000);
  if (
    response.expires_at < response.issued_at ||
    response.expires_at - response.issued_at > MAX_CHALLENGE_SECONDS ||
    now > response.expires_at
  ) {
    return reject("challenge_expired");
  }
  const ours =
    challenge &&
    response.nonce === challenge.nonce &&
    response.event_id === challenge.event_id &&
    response.gate_id === challenge.gate_id &&
    response.gate_id === (gateId ?? challenge.gate_id) &&
    response.issued_at === challenge.issued_at &&
    response.expires_at === challenge.expires_at;
  if (!ours) return reject("unknown_nonce");
  if (!(await store.consumeNonce(response.event_id, response.nonce, nowMs))) return reject("nonce_reused");

  const ticket = await store.getTicket(response.event_id, response.ticket_id);
  if (!ticket || ticket.outpoint !== response.outpoint || ticket.holder_pubkey !== response.pubkey) {
    return reject("not_holder", { ticket_id: response.ticket_id });
  }
  if (!verifySignature(response)) return reject("bad_signature", { ticket_id: response.ticket_id });

  const at = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const entry = await store.markUsed(response.event_id, response.ticket_id, {
    at,
    gateId: response.gate_id,
    response, // kept to send to POST /gate/sync later (GATE-09)
  });
  if (!entry.accepted) {
    return reject("already_used", { ticket_id: response.ticket_id, first_checkin_at: entry.first.at });
  }
  return { result: "accepted", ticket_id: response.ticket_id, first_checkin_at: at, offline: true };
}
