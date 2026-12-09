// MODEL-23: a ticket proof packed small enough for one QR code.
import { describe, expect, it } from "vitest";
import { base45Decode, base45Encode } from "../../packages/ui/src/gatePayload.js";
import {
  PROOF_QR_HEADERS,
  PROOF_QR_PREFIX,
  buildBundle,
  decodeProofQr,
  encodeProofQr,
  headerHash,
  meetsTarget,
  merkleRoot,
  qrMatrix,
  verifyBundle,
} from "../../packages/ui/src/index.js";

const TXID = "cd".repeat(32);
const OTHERS = ["01".repeat(32), "02".repeat(32), "03".repeat(32)];

async function mine(fromHeight, roots, previous = "ab".repeat(32)) {
  const headers = [];
  for (const [i, merkleroot] of roots.entries()) {
    const fields = { height: fromHeight + i, version: 536870912, previous, merkleroot, time: 1796746192 + i * 10, bits: "207fffff" };
    let nonce = 0;
    let hash = await headerHash({ ...fields, nonce });
    while (!meetsTarget(hash, fields.bits)) hash = await headerHash({ ...fields, nonce: ++nonce });
    headers.push({ ...fields, nonce, hash });
    previous = hash;
  }
  return headers;
}

/** A 4-transaction block (2-step Merkle path) with `onTop` headers above it. */
async function bundle(onTop = 4) {
  const txids = [OTHERS[0], TXID, OTHERS[1], OTHERS[2]];
  const roots = [await merkleRoot(txids), ...Array.from({ length: onTop }, (_, i) => String(i + 1).repeat(64).slice(0, 64))];
  const chain = await mine(116, roots);
  return buildBundle({ outpoint: `${TXID}:1`, block: { ...chain[0], txids }, headers: chain, network: "regtest" });
}

describe("proof QR", () => {
  it("round-trips a bundle, keeping the first headers on top, and still verifies", async () => {
    const original = await bundle(4);
    const text = encodeProofQr(original);
    const decoded = await decodeProofQr(text);
    expect(decoded.outpoint).toBe(original.outpoint);
    expect(decoded.txid).toBe(TXID);
    expect(decoded.block).toEqual(original.block);
    expect(decoded.merkle).toEqual(original.merkle);
    expect(decoded.headers).toEqual(original.headers.slice(0, PROOF_QR_HEADERS));
    // What a QR leaves out: when it was made and on which network.
    expect(decoded.created_at).toBeNull();
    expect(decoded.network).toBeNull();
    expect(await verifyBundle(decoded)).toMatchObject({ state: "valid", height: 116, confirmations: 4, depth: 2 });
  });

  it("fits one QR code in Alphanumeric mode", async () => {
    const text = encodeProofQr(await bundle(4));
    expect(text.startsWith(PROOF_QR_PREFIX)).toBe(true);
    expect(text).toMatch(/^[0-9A-Z $%*+\-./:]+$/);
    // 429 bytes for a 2-step path and 3 headers on top.
    expect(base45Decode(text.slice(PROOF_QR_PREFIX.length))).toHaveLength(429);
    expect(text).toHaveLength(649);
    expect(qrMatrix(text, "L").length).toBe(73); // version 14
  });

  it("keeps fewer headers when asked, and a block with none on top", async () => {
    const original = await bundle(2);
    expect((await decodeProofQr(encodeProofQr(original, { maxHeaders: 1 }))).headers).toHaveLength(1);
    const bare = await decodeProofQr(encodeProofQr({ ...original, headers: [] }));
    expect(await verifyBundle(bare)).toMatchObject({ state: "valid", confirmations: 1 });
  });

  it("decodes a tampered path into a proof that fails", async () => {
    const original = await bundle(1);
    const branch = ["ee".repeat(32), ...original.merkle.branch.slice(1)];
    const decoded = await decodeProofQr(encodeProofQr({ ...original, merkle: { ...original.merkle, branch } }));
    expect((await verifyBundle(decoded)).state).toBe("bad-merkle");
  });

  it("decodes a header changed after mining into a proof that fails", async () => {
    const original = await bundle(2);
    const headers = [{ ...original.headers[0], time: original.headers[0].time + 1 }, original.headers[1]];
    const decoded = await decodeProofQr(encodeProofQr({ ...original, headers }));
    // The hash is recomputed from the bytes, so it either lacks the work or the header above no longer links to it.
    const result = await verifyBundle(decoded);
    expect(result.state).toBe("bad-chain");
    expect([117, 118]).toContain(result.failedAt);
  });

  it("refuses text that is not a proof QR", async () => {
    const text = encodeProofQr(await bundle(1));
    const bytes = base45Decode(text.slice(PROOF_QR_PREFIX.length));
    await expect(decodeProofQr("hello")).rejects.toThrow("not a ticket proof QR");
    await expect(decodeProofQr(`${PROOF_QR_PREFIX}???`)).rejects.toThrow();
    await expect(decodeProofQr(PROOF_QR_PREFIX + base45Encode(bytes.slice(0, 40)))).rejects.toThrow();
    await expect(decodeProofQr(PROOF_QR_PREFIX + base45Encode(bytes.slice(0, -1)))).rejects.toThrow("cut short");
    const longer = new Uint8Array([...bytes, 0]);
    await expect(decodeProofQr(PROOF_QR_PREFIX + base45Encode(longer))).rejects.toThrow("trailing");
    const v2 = Uint8Array.from(bytes);
    v2[0] = 2;
    await expect(decodeProofQr(PROOF_QR_PREFIX + base45Encode(v2))).rejects.toThrow("not a ticket proof QR");
  });

  it("refuses to pack a proof too large for the format", async () => {
    const original = await bundle(0);
    expect(() => encodeProofQr({ ...original, outpoint: `${TXID}:70000` })).toThrow("too large");
  });
});
