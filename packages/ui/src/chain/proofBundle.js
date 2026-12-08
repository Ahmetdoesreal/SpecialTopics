// MODEL-20: a ticket's chain proof as a file anyone can check without a node.
//
// The wallet already checks, on the device, that the ticket's transaction is in
// a block (Merkle proof) and that the headers from that block to the tip carry
// their proof of work and link up (header chain). A proof bundle writes down
// exactly what those checks used: the block's header, the transaction's Merkle
// path and the headers on top. verifyBundle() repeats the checks from the file
// alone, so an organizer, a gate or the holder can verify it later, offline,
// with no node and no API to trust.
//
// What a bundle proves: the transaction was in a block buried under N blocks of
// work, as of when the bundle was made. What it does not: that the output is
// still unspent now. That needs a node (or two) and is checked at the gate.

import { checkHeaders, headerHash, meetsTarget } from "./header.js";
import { merkleBranch, rootFromBranch } from "./merkle.js";

export const BUNDLE_FORMAT = "campus-tickets/ticket-proof@1";
const HASH = /^[0-9a-f]{64}$/;
const HEADER_KEYS = ["height", "hash", "version", "previous", "merkleroot", "time", "bits", "nonce"];

const pickHeader = (h) => Object.fromEntries(HEADER_KEYS.map((key) => [key, h[key] ?? null]));

/**
 * Writes a bundle for `outpoint` from what the wallet read off its node: the
 * block (with its txids and header fields) and the headers from that block up
 * (lowest first, the block itself included or not). Throws when the txid is not
 * in the block.
 */
export async function buildBundle({ outpoint, block, headers = [], network = null, createdAt = new Date() }) {
  const [txid] = String(outpoint).split(":");
  const index = block.txids.findIndex((t) => t.toLowerCase() === txid.toLowerCase());
  if (index < 0) throw new Error("the transaction is not in this block");
  return {
    format: BUNDLE_FORMAT,
    network,
    outpoint,
    txid: txid.toLowerCase(),
    created_at: createdAt.toISOString(),
    block: pickHeader(block),
    merkle: { index, branch: await merkleBranch(block.txids, index), tx_count: block.txids.length },
    headers: headers.filter((h) => h.height > block.height).map(pickHeader),
  };
}

/** Parses a bundle file's text; throws with a readable reason. */
export function parseBundle(text) {
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    throw new Error("not JSON");
  }
  if (bundle?.format !== BUNDLE_FORMAT) throw new Error("not a ticket proof");
  return bundle;
}

/**
 * Checks a bundle from its own contents. `{state, ...}` where state is
 * - `valid`, with `height` (the block), `confirmations` (the block and the
 *   headers on top), `depth` (Merkle path length) and `tip` (the last header);
 * - `malformed`: fields missing or of the wrong shape;
 * - `bad-merkle`: the txid's path does not reach the block's Merkle root;
 * - `bad-block`: the block header does not hash to its hash or lacks the work;
 * - `bad-chain`: a header on top fails (`failedAt` names it).
 */
export async function verifyBundle(bundle) {
  const malformed = { state: "malformed" };
  const { txid, block, merkle, headers } = bundle ?? {};
  if (bundle?.format !== BUNDLE_FORMAT || !HASH.test(txid ?? "") || !block || !merkle) return malformed;
  if (!Array.isArray(merkle.branch) || !merkle.branch.every((h) => HASH.test(h))) return malformed;
  if (!Number.isInteger(merkle.index) || merkle.index < 0 || !Array.isArray(headers)) return malformed;
  if (!HASH.test(block.hash ?? "") || !HASH.test(block.merkleroot ?? "")) return malformed;
  if (String(bundle.outpoint ?? "").split(":")[0] !== txid) return malformed;

  if ((await rootFromBranch(txid, merkle.index, merkle.branch)) !== block.merkleroot) {
    return { state: "bad-merkle", height: block.height };
  }
  let blockHash;
  try {
    blockHash = await headerHash(block);
  } catch {
    return malformed;
  }
  if (blockHash !== block.hash || !meetsTarget(block.hash, block.bits)) {
    return { state: "bad-block", height: block.height };
  }
  let chain;
  try {
    chain = await checkHeaders([block, ...headers]);
  } catch {
    return malformed;
  }
  if (chain.state !== "valid") return { state: "bad-chain", height: block.height, failedAt: chain.failedAt };
  const top = headers.at(-1) ?? block;
  return {
    state: "valid",
    height: block.height,
    confirmations: headers.length + 1,
    depth: merkle.branch.length,
    tip: { height: top.height, hash: top.hash },
  };
}

/** The file name a bundle is saved under: bilet-kaniti-<first 8 of txid>-<vout>.json. */
export function bundleFileName(bundle) {
  const [txid, vout = "0"] = String(bundle.outpoint).split(":");
  return `bilet-kaniti-${txid.slice(0, 8)}-${vout}.json`;
}
