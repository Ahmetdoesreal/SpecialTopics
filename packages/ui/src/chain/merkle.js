// MODEL-18: Merkle proofs in the browser.
//
// A block header commits to every transaction in the block through its Merkle
// root: txids hashed in pairs (double SHA-256) up to one hash. Recomputing that
// root from the block's txids, and checking a txid's path to it, lets an app see
// for itself that a transaction is in a block whose header the node reported,
// instead of taking the node's word for "this tx is in block N".
//
// txids are shown big-endian (as bitcoind prints them); the hashing runs on the
// internal little-endian bytes, so every hash is reversed on the way in and out.

const fromHex = (text) => new Uint8Array(text.match(/../g).map((b) => parseInt(b, 16)));
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const internal = (displayHex) => fromHex(displayHex).reverse();
const display = (bytes) => toHex(new Uint8Array(bytes).reverse());

async function sha256d(bytes) {
  const once = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", once));
}

async function hashPair(left, right) {
  const joined = new Uint8Array(64);
  joined.set(left, 0);
  joined.set(right, 32);
  return sha256d(joined);
}

function checkTxids(txids) {
  if (!Array.isArray(txids) || txids.length === 0) throw new Error("a block has at least one transaction");
  for (const txid of txids) {
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error(`not a txid: ${txid}`);
  }
}

/** The Merkle root of a block's txids (display hex), as its header carries it. */
export async function merkleRoot(txids) {
  checkTxids(txids);
  let level = txids.map(internal);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      // An odd level pairs its last hash with itself.
      next.push(await hashPair(level[i], level[i + 1] ?? level[i]));
    }
    level = next;
  }
  return display(level[0]);
}

/**
 * The path from the txid at `index` up to the root: the sibling hash at every
 * level (display hex), bottom first. Its length is the proof's depth.
 */
export async function merkleBranch(txids, index) {
  checkTxids(txids);
  if (!Number.isInteger(index) || index < 0 || index >= txids.length) throw new Error("index outside the block");
  const branch = [];
  let level = txids.map(internal);
  let at = index;
  while (level.length > 1) {
    const sibling = at % 2 === 0 ? (level[at + 1] ?? level[at]) : level[at - 1];
    branch.push(display(sibling));
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(await hashPair(level[i], level[i + 1] ?? level[i]));
    level = next;
    at = Math.floor(at / 2);
  }
  return branch;
}

/**
 * MODEL-22: every level of the tree, display hex, from the txids (level 0) up
 * to the root, as merkleRoot builds it. For drawing a tree.
 */
export async function merkleLevels(txids) {
  checkTxids(txids);
  let level = txids.map(internal);
  const levels = [level.map(display)];
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(await hashPair(level[i], level[i + 1] ?? level[i]));
    level = next;
    levels.push(level.map(display));
  }
  return levels;
}

/** The root a txid reaches through `branch` from position `index`. */
export async function rootFromBranch(txid, index, branch) {
  let hash = internal(txid);
  let at = index;
  for (const sibling of branch) {
    hash = at % 2 === 0 ? await hashPair(hash, internal(sibling)) : await hashPair(internal(sibling), hash);
    at = Math.floor(at / 2);
  }
  return display(hash);
}

/**
 * Is `txid` in a block with these `txids` and this header `root`? Recomputes the
 * root from all txids and, separately, from the txid's own branch alone (what a
 * light client would get), and needs both to match the header.
 *
 * `{state, index, depth, txCount, root}` where state is
 * - `included`: the txid is in the block and both roots match the header;
 * - `absent`: the txid is not among the block's transactions;
 * - `mismatch`: the txids do not hash to the header's root (the node's answer
 *   does not hold together).
 */
export async function proveInclusion({ txid, txids, root }) {
  const txCount = txids.length;
  const computed = await merkleRoot(txids);
  const wanted = String(root).toLowerCase();
  if (computed !== wanted) return { state: "mismatch", index: null, depth: null, txCount, root: computed };
  const index = txids.findIndex((t) => t.toLowerCase() === String(txid).toLowerCase());
  if (index < 0) return { state: "absent", index: null, depth: null, txCount, root: computed };
  const branch = await merkleBranch(txids, index);
  const fromBranch = await rootFromBranch(txids[index].toLowerCase(), index, branch);
  return {
    state: fromBranch === wanted ? "included" : "mismatch",
    index,
    depth: branch.length,
    txCount,
    root: computed,
  };
}
