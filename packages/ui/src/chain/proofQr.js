// MODEL-23: a ticket proof small enough for one QR code.
//
// The proof file (proofBundle.js) is JSON and can carry up to 100 headers. For
// handing a proof over in person, the seller's phone shows it as a QR code and
// the buyer's phone reads it. This packs the same proof into bytes:
//
//   1  format version (1)
//   32 txid           2 vout          4 block height
//   80 block header (the bytes its hash is taken over)
//   2  Merkle index   1 path length d  32*d path hashes   2 tx count
//   1  headers on top n               80*n headers
//
// written as "CTP1:" + base45(bytes), which a QR code holds in Alphanumeric
// mode. Hashes are not sent: each one is the hash of its 80 header bytes, so the
// reader recomputes them, and verifyBundle still checks every header's work and
// its link to the one below. With a 2-step path and 3 headers on top that is
// 429 bytes, 649 characters with the prefix: a version 14 code (73 modules) at level L.

import { base45Decode, base45Encode } from "../gatePayload.js";
import { headerBytes, headerHash } from "./header.js";
import { BUNDLE_FORMAT } from "./proofBundle.js";

export const PROOF_QR_PREFIX = "CTP1:";
/** Headers on top kept in a QR proof: enough to show the block is buried, small enough to scan. */
export const PROOF_QR_HEADERS = 3;

const fromHex = (text) => new Uint8Array(text.match(/../g).map((b) => parseInt(b, 16)));
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The packed proof text for a bundle, keeping at most `maxHeaders` headers on top. */
export function encodeProofQr(bundle, { maxHeaders = PROOF_QR_HEADERS } = {}) {
  const [txid, voutText = "0"] = String(bundle.outpoint).split(":");
  const vout = Number(voutText);
  const { index, branch, tx_count: txCount } = bundle.merkle;
  if (!Number.isInteger(vout) || vout > 0xffff || index > 0xffff || branch.length > 0xff || txCount > 0xffff) {
    throw new Error("proof too large for a QR code");
  }
  const headers = bundle.headers.slice(0, maxHeaders);
  const size = 1 + 32 + 2 + 4 + 80 + 2 + 1 + 32 * branch.length + 2 + 1 + 80 * headers.length;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let at = 0;
  bytes[at++] = 1;
  bytes.set(fromHex(txid), at);
  at += 32;
  view.setUint16(at, vout, true);
  at += 2;
  view.setUint32(at, bundle.block.height, true);
  at += 4;
  bytes.set(headerBytes(bundle.block), at);
  at += 80;
  view.setUint16(at, index, true);
  at += 2;
  bytes[at++] = branch.length;
  for (const hash of branch) {
    bytes.set(fromHex(hash), at);
    at += 32;
  }
  view.setUint16(at, txCount, true);
  at += 2;
  bytes[at++] = headers.length;
  for (const header of headers) {
    bytes.set(headerBytes(header), at);
    at += 80;
  }
  return PROOF_QR_PREFIX + base45Encode(bytes);
}

/** The header fields of 80 header bytes at `height`, with its hash computed. */
async function readHeader(bytes, height) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, 80);
  const header = {
    height,
    version: view.getInt32(0, true),
    previous: toHex(bytes.slice(4, 36).reverse()),
    merkleroot: toHex(bytes.slice(36, 68).reverse()),
    time: view.getUint32(68, true),
    bits: view.getUint32(72, true).toString(16).padStart(8, "0"),
    nonce: view.getUint32(76, true),
  };
  return { ...header, hash: await headerHash(header) };
}

/** A proof bundle from a packed QR text; throws when it is not one. */
export async function decodeProofQr(text) {
  if (typeof text !== "string" || !text.startsWith(PROOF_QR_PREFIX)) throw new Error("not a ticket proof QR");
  const bytes = base45Decode(text.slice(PROOF_QR_PREFIX.length));
  if (!bytes || bytes.length < 1 + 32 + 2 + 4 + 80 + 2 + 1 + 2 + 1 || bytes[0] !== 1) {
    throw new Error("not a ticket proof QR");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 1;
  const need = (n) => {
    if (at + n > bytes.length) throw new Error("ticket proof QR is cut short");
  };
  const txid = toHex(bytes.slice(at, at + 32));
  at += 32;
  const vout = view.getUint16(at, true);
  at += 2;
  const height = view.getUint32(at, true);
  at += 4;
  const block = await readHeader(bytes.slice(at, at + 80), height);
  at += 80;
  const index = view.getUint16(at, true);
  at += 2;
  const depth = bytes[at++];
  need(32 * depth + 3);
  const branch = [];
  for (let i = 0; i < depth; i++) {
    branch.push(toHex(bytes.slice(at, at + 32)));
    at += 32;
  }
  const txCount = view.getUint16(at, true);
  at += 2;
  const count = bytes[at++];
  need(80 * count);
  const headers = [];
  for (let i = 0; i < count; i++) {
    headers.push(await readHeader(bytes.slice(at, at + 80), height + i + 1));
    at += 80;
  }
  if (at !== bytes.length) throw new Error("ticket proof QR has trailing bytes");
  return {
    format: BUNDLE_FORMAT,
    network: null,
    outpoint: `${txid}:${vout}`,
    txid,
    created_at: null,
    block,
    merkle: { index, branch, tx_count: txCount },
    headers,
  };
}
