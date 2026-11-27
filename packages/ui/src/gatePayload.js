// The compact form of the wallet's gate answer QR (GATE-06, contracts/gate-message-v1.md §7).
//
// The JSON answer is about 560 bytes: a version-17 QR, 93 modules (101 with the
// quiet zone), the slowest and hardest thing the gate reads. Half of it repeats
// what the gate already knows: event, gate and validity of its own challenge.
// The compact form carries only what the gate cannot know, as bytes:
//
//   nonce (32) | ticket txid (32) | ticket vout (4, big-endian)
//   | outpoint txid (32) | outpoint vout (4) | pubkey (33) | sig (64)   = 201 bytes
//
// written as  "CTG1:" + base45(bytes)  (RFC 9285): 307 characters, all in the QR
// alphanumeric set, so the code is a version-10 QR, 57 modules (65 with the
// quiet zone). The gate finds the challenge by its nonce and rebuilds the full
// answer, which is what the API and the offline check verify; the signature is
// over the same message either way.

export const COMPACT_PREFIX = "CTG1:";
export const COMPACT_BYTES = 201;
const BASE45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
const HEX64 = /^[0-9a-f]{64}$/;
const OUTPOINT = /^([0-9a-f]{64}):([0-9]{1,10})$/;

/** RFC 9285 base45 of `bytes`. */
export function base45Encode(bytes) {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    let n = bytes[i] * 256 + bytes[i + 1];
    const c = n % 45;
    n = (n - c) / 45;
    const d = n % 45;
    const e = (n - d) / 45;
    out += BASE45[c] + BASE45[d] + BASE45[e];
  }
  if (bytes.length % 2 === 1) {
    const n = bytes[bytes.length - 1];
    out += BASE45[n % 45] + BASE45[Math.floor(n / 45)];
  }
  return out;
}

/** Bytes of a base45 text; null when it is not valid base45. */
export function base45Decode(text) {
  if (typeof text !== "string" || text.length % 3 === 1) return null;
  const values = [];
  for (const char of text) {
    const value = BASE45.indexOf(char);
    if (value < 0) return null;
    values.push(value);
  }
  const bytes = [];
  for (let i = 0; i < values.length; i += 3) {
    if (i + 2 < values.length) {
      const n = values[i] + values[i + 1] * 45 + values[i + 2] * 2025;
      if (n > 0xffff) return null;
      bytes.push(n >> 8, n & 0xff);
    } else {
      const n = values[i] + values[i + 1] * 45;
      if (n > 0xff) return null;
      bytes.push(n);
    }
  }
  return Uint8Array.from(bytes);
}

function hexToBytes(hex, out, at) {
  for (let i = 0; i < hex.length; i += 2) out[at + i / 2] = parseInt(hex.slice(i, i + 2), 16);
}

function bytesToHex(bytes, from, length) {
  let hex = "";
  for (let i = from; i < from + length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

function writeOutpoint(outpoint, out, at) {
  const [, txid, vout] = OUTPOINT.exec(outpoint);
  const n = Number(vout);
  if (n > 0xffffffff) throw new Error("vout out of range");
  hexToBytes(txid, out, at);
  new DataView(out.buffer).setUint32(at + 32, n, false);
}

function readOutpoint(bytes, at) {
  return `${bytesToHex(bytes, at, 32)}:${new DataView(bytes.buffer, bytes.byteOffset).getUint32(at + 32, false)}`;
}

/** The compact QR text of a signed gate answer (the JSON form, contract §5). */
export function encodeCompactResponse(response) {
  const { nonce, ticket_id: ticketId, outpoint, pubkey, sig } = response ?? {};
  if (!HEX64.test(nonce ?? "") || !OUTPOINT.test(ticketId ?? "") || !OUTPOINT.test(outpoint ?? "")) {
    throw new Error("not a gate answer: nonce, ticket_id and outpoint are needed");
  }
  if (!/^0[23][0-9a-f]{64}$/.test(pubkey ?? "") || !/^[0-9a-f]{128}$/.test(sig ?? "")) {
    throw new Error("not a gate answer: pubkey and sig are needed");
  }
  const bytes = new Uint8Array(COMPACT_BYTES);
  hexToBytes(nonce, bytes, 0);
  writeOutpoint(ticketId, bytes, 32);
  writeOutpoint(outpoint, bytes, 68);
  hexToBytes(pubkey, bytes, 104);
  hexToBytes(sig, bytes, 137);
  return COMPACT_PREFIX + base45Encode(bytes);
}

/** Whether `text` claims to be a compact answer (it may still be malformed). */
export function isCompactResponse(text) {
  return typeof text === "string" && text.startsWith(COMPACT_PREFIX);
}

/**
 * The fields of a compact answer: { nonce, ticket_id, outpoint, pubkey, sig },
 * or null when the text is not a well-formed one.
 */
export function decodeCompactResponse(text) {
  if (!isCompactResponse(text)) return null;
  const bytes = base45Decode(text.slice(COMPACT_PREFIX.length));
  if (!bytes || bytes.length !== COMPACT_BYTES) return null;
  return {
    nonce: bytesToHex(bytes, 0, 32),
    ticket_id: readOutpoint(bytes, 32),
    outpoint: readOutpoint(bytes, 68),
    pubkey: bytesToHex(bytes, 104, 33),
    sig: bytesToHex(bytes, 137, 64),
  };
}

/** The full answer (contract §5) for compact `fields`, given the challenge they answer. */
export function expandCompactResponse(fields, challenge) {
  return {
    v: 1,
    type: "gate-response",
    event_id: challenge.event_id,
    gate_id: challenge.gate_id,
    ticket_id: fields.ticket_id,
    outpoint: fields.outpoint,
    nonce: fields.nonce,
    issued_at: challenge.issued_at,
    expires_at: challenge.expires_at,
    pubkey: fields.pubkey,
    sig: fields.sig,
  };
}
