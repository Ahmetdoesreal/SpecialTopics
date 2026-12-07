// MODEL-19: block headers checked in the browser.
//
// A block's hash is the double SHA-256 of its 80-byte header: version, the
// previous block's hash, the Merkle root, time, the difficulty target ("bits")
// and the nonce. Rebuilding those 80 bytes from the fields a node reports and
// hashing them shows that the hash belongs to those fields; comparing the hash
// with the target the bits encode shows the block carries the proof of work it
// claims; and each header naming the hash of the one before it shows the blocks
// form one chain. Together that is what a light client checks before it counts
// confirmations, instead of taking a node's word for them.

const fromHex = (text) => new Uint8Array(text.match(/../g).map((b) => parseInt(b, 16)));
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const HASH = /^[0-9a-f]{64}$/i;
const ZERO_HASH = "0".repeat(64);

async function sha256d(bytes) {
  const once = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", once));
}

/** `bits` as bitcoind prints it ("207fffff") or as a number. */
function bitsNumber(bits) {
  const n = typeof bits === "number" ? bits : parseInt(String(bits), 16);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`not a bits value: ${bits}`);
  return n;
}

/** The 80 header bytes, in the order and byte order the hash is taken over. */
export function headerBytes({ version, previous, merkleroot, time, bits, nonce }) {
  const prev = previous ?? ZERO_HASH;
  if (!HASH.test(prev)) throw new Error(`not a block hash: ${prev}`);
  if (!HASH.test(merkleroot ?? "")) throw new Error(`not a Merkle root: ${merkleroot}`);
  const bytes = new Uint8Array(80);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, version, true);
  bytes.set(fromHex(prev).reverse(), 4);
  bytes.set(fromHex(merkleroot).reverse(), 36);
  view.setUint32(68, time, true);
  view.setUint32(72, bitsNumber(bits), true);
  view.setUint32(76, nonce, true);
  return bytes;
}

/** The block hash (display hex) of a header's fields. */
export async function headerHash(header) {
  return toHex((await sha256d(headerBytes(header))).reverse());
}

/**
 * The target the compact `bits` encode: the block hash, read as a number, may
 * not exceed it. A sign bit or an empty mantissa encodes no valid target (0n).
 */
export function targetFromBits(bits) {
  const n = bitsNumber(bits);
  const exponent = n >>> 24;
  const mantissa = n & 0x007fffff;
  if (n & 0x00800000 || mantissa === 0) return 0n;
  return exponent <= 3
    ? BigInt(mantissa) >> BigInt(8 * (3 - exponent))
    : BigInt(mantissa) << BigInt(8 * (exponent - 3));
}

/** Does this block hash (display hex) meet the target its bits encode? */
export function meetsTarget(hash, bits) {
  const target = targetFromBits(bits);
  return target > 0n && BigInt(`0x${hash}`) <= target;
}

/**
 * Checks headers in height order (lowest first), as `{height, hash, version,
 * previous, merkleroot, time, bits, nonce}`:
 * - every hash is the hash of its own fields;
 * - every hash meets its target;
 * - every header after the first names the one before it.
 *
 * `{state, count, failedAt}` where state is `valid`, `bad-hash` (the fields do
 * not hash to the reported hash), `bad-work` (the hash misses its target) or
 * `broken-link` (a header does not follow the one before it); `failedAt` is the
 * height where it went wrong.
 */
export async function checkHeaders(headers) {
  if (!Array.isArray(headers) || headers.length === 0) throw new Error("no headers to check");
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    const fail = (state) => ({ state, count: headers.length, failedAt: h.height ?? null });
    if (i > 0 && String(h.previous).toLowerCase() !== String(headers[i - 1].hash).toLowerCase()) {
      return fail("broken-link");
    }
    if ((await headerHash(h)) !== String(h.hash).toLowerCase()) return fail("bad-hash");
    if (!meetsTarget(h.hash, h.bits)) return fail("bad-work");
  }
  return { state: "valid", count: headers.length, failedAt: null };
}
