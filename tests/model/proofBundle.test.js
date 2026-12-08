// MODEL-20: a ticket's chain proof as a file, checked from the file alone.
import { describe, expect, it } from "vitest";
import {
  BUNDLE_FORMAT,
  buildBundle,
  bundleFileName,
  headerHash,
  meetsTarget,
  merkleRoot,
  parseBundle,
  verifyBundle,
} from "../../packages/ui/src/index.js";

const TXID = "cd".repeat(32);
const OTHERS = ["01".repeat(32), "02".repeat(32), "03".repeat(32)];

/** Regtest-style headers on top of each other, each mined to meet its target. */
async function mine(fromHeight, roots, previous = "00".repeat(32)) {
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

async function fixture() {
  const txids = [OTHERS[0], TXID, OTHERS[1], OTHERS[2]];
  const chain = await mine(116, [await merkleRoot(txids), "11".repeat(32), "22".repeat(32)]);
  const block = { ...chain[0], txids };
  return { block, chain };
}

describe("proof bundle", () => {
  it("writes what the checks used and verifies from the file alone", async () => {
    const { block, chain } = await fixture();
    const bundle = await buildBundle({
      outpoint: `${TXID}:1`,
      block,
      headers: chain,
      network: "regtest",
      createdAt: new Date("2026-12-08T20:00:00Z"),
    });
    expect(bundle).toMatchObject({
      format: BUNDLE_FORMAT,
      network: "regtest",
      outpoint: `${TXID}:1`,
      txid: TXID,
      created_at: "2026-12-08T20:00:00.000Z",
      merkle: { index: 1, tx_count: 4 },
    });
    expect(bundle.merkle.branch).toHaveLength(2);
    // The block itself is not repeated among the headers on top, and no txids are kept.
    expect(bundle.headers.map((h) => h.height)).toEqual([117, 118]);
    expect(bundle.block.txids).toBeUndefined();
    const roundTrip = parseBundle(JSON.stringify(bundle));
    expect(await verifyBundle(roundTrip)).toEqual({
      state: "valid",
      height: 116,
      confirmations: 3,
      depth: 2,
      tip: { height: 118, hash: chain[2].hash },
    });
    expect(bundleFileName(bundle)).toBe("bilet-kaniti-cdcdcdcd-1.json");
  });

  it("refuses a txid that is not in the block", async () => {
    const { block } = await fixture();
    await expect(buildBundle({ outpoint: `${"ee".repeat(32)}:0`, block })).rejects.toThrow();
  });

  it("names what does not hold in an edited file", async () => {
    const { block, chain } = await fixture();
    const good = await buildBundle({ outpoint: `${TXID}:1`, block, headers: chain });
    const otherTx = { ...good, txid: OTHERS[0], outpoint: `${OTHERS[0]}:0` };
    expect(await verifyBundle(otherTx)).toEqual({ state: "bad-merkle", height: 116 });
    const moved = { ...good, merkle: { ...good.merkle, index: 2 } };
    expect((await verifyBundle(moved)).state).toBe("bad-merkle");
    // A block whose root is changed to match a forged path no longer hashes to its hash.
    const reblocked = { ...good, block: { ...good.block, nonce: good.block.nonce + 1 } };
    expect(await verifyBundle(reblocked)).toEqual({ state: "bad-block", height: 116 });
    const reordered = { ...good, headers: [good.headers[1], good.headers[0]] };
    expect(await verifyBundle(reordered)).toMatchObject({ state: "bad-chain", failedAt: 118 });
    const unworked = { ...good, headers: [{ ...good.headers[0], bits: "1d00ffff" }] };
    expect(await verifyBundle(unworked)).toMatchObject({ state: "bad-chain", failedAt: 117 });
  });

  it("calls anything else malformed", async () => {
    const { block } = await fixture();
    const good = await buildBundle({ outpoint: `${TXID}:1`, block });
    expect(await verifyBundle(good)).toMatchObject({ state: "valid", confirmations: 1, tip: { height: 116 } });
    for (const broken of [
      null,
      { ...good, format: "x" },
      { ...good, txid: "zz" },
      { ...good, outpoint: `${OTHERS[0]}:1` },
      { ...good, merkle: { ...good.merkle, branch: ["nope"] } },
      { ...good, merkle: { ...good.merkle, index: -1 } },
      { ...good, headers: "none" },
      { ...good, block: { ...good.block, merkleroot: undefined } },
    ]) {
      expect(await verifyBundle(broken)).toEqual({ state: "malformed" });
    }
    expect(() => parseBundle("{")).toThrow("not JSON");
    expect(() => parseBundle('{"format":"other"}')).toThrow("not a ticket proof");
  });
});
