// MODEL-16: read the chain straight from a node's REST interface (bitcoind -rest),
// so an app checks what it shows against its own node instead of trusting the API.
// In development each app reaches its node through a Vite proxy (`/node`).

import { confirmationsAt } from "./format.js";

export class NodeError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = "NodeError";
    this.status = status;
  }
}

/**
 * `baseUrl` is the node's REST root (`/node/rest` through the proxy, or
 * `http://127.0.0.1:18502/rest`). Every method rejects with `NodeError` when the
 * node does not answer or answers with an error.
 */
export function createNodeRest({ baseUrl = "/node/rest", fetch: fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const base = baseUrl.replace(/\/$/, "");

  async function get(path) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let response;
    try {
      response = await fetchImpl(`${base}/${path}`, { signal: controller?.signal });
    } catch (error) {
      throw new NodeError(`node unreachable: ${error.message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!response.ok) throw new NodeError(`node answered ${response.status}`, { status: response.status });
    try {
      return await response.json();
    } catch {
      throw new NodeError("node answered something that is not JSON");
    }
  }

  async function chainInfo() {
    const info = await get("chaininfo.json");
    return {
      network: info.chain,
      height: info.blocks,
      tip: info.bestblockhash,
      // MODEL-17: how far the node is behind the headers it knows, and when its tip was mined.
      headers: info.headers ?? info.blocks,
      tipTime: info.time ?? null,
    };
  }

  /** The last `count` blocks, newest first: height, hash, time, tx_count. */
  async function recentBlocks(count = 8) {
    const { height, tip } = await chainInfo();
    const n = Math.min(count, height + 1);
    // /rest/headers walks forward from a hash, so start `n - 1` blocks below the tip.
    const startHash = n > 1 ? (await get(`blockhashbyheight/${height - n + 1}.json`)).blockhash : tip;
    const headers = await get(`headers/${startHash}.json?count=${n}`);
    return headers
      .map((h) => ({ height: h.height, hash: h.hash, time: h.time, tx_count: h.nTx }))
      .sort((a, b) => b.height - a.height);
  }

  /** A transaction with its block (needs -txindex on the node, or the tx in the mempool). */
  async function transaction(txid) {
    const tx = await get(`tx/${txid}.json`);
    let height = null;
    if (tx.blockhash) {
      const [header] = await get(`headers/${tx.blockhash}.json?count=1`);
      height = header?.height ?? null;
    }
    return { txid: tx.txid, blockhash: tx.blockhash ?? null, height, vout: tx.vout };
  }

  /**
   * One output as the node's UTXO set has it: `unspent` false when it was spent (or
   * never existed); otherwise its script, value, the block it was mined in and how
   * many confirmations it has (0 while in the mempool).
   */
  async function output(outpoint) {
    const [txid, vout] = outpoint.split(":");
    const answer = await get(`getutxos/checkmempool/${txid}-${vout}.json`);
    const [utxo] = answer.utxos ?? [];
    if (!utxo) return { unspent: false, tip: answer.chainHeight };
    const mined = utxo.height > 0 && utxo.height <= answer.chainHeight;
    return {
      unspent: true,
      tip: answer.chainHeight,
      height: mined ? utxo.height : null,
      confirmations: mined ? confirmationsAt(utxo.height, answer.chainHeight) : 0,
      scriptHex: utxo.scriptPubKey?.hex ?? null,
      valueSats: Math.round((utxo.value ?? 0) * 1e8),
    };
  }

  /**
   * MODEL-18: one block by height or hash, without its transactions' details:
   * `{height, hash, time, merkleroot, txids, previous}` plus (MODEL-19) the rest
   * of its header: `version`, `bits` and `nonce`. Enough to recompute the Merkle
   * root, prove a txid is in the block (merkle.js) and re-hash its header
   * (header.js).
   */
  async function block(at) {
    const hash = typeof at === "number" ? (await get(`blockhashbyheight/${at}.json`)).blockhash : at;
    const b = await get(`block/notxdetails/${hash}.json`);
    return { ...headerFields(b), txids: b.tx ?? [] };
  }

  /**
   * MODEL-19: `count` headers from height `from` upward, lowest first, each with
   * every field its hash is taken over (see header.js). Stops at the tip.
   */
  async function headers(from, count) {
    const { blockhash } = await get(`blockhashbyheight/${from}.json`);
    const list = await get(`headers/${blockhash}.json?count=${count}`);
    return list.map(headerFields).sort((a, b) => a.height - b.height);
  }

  /**
   * MODEL-21: the node's mempool, the transactions waiting for a block, highest
   * fee rate first (the order a miner fills the next block in):
   * `{txid, vsize, feeSats, feeRate, time, depends}`. feeRate is sat/vB.
   */
  async function mempool() {
    const contents = await get("mempool/contents.json");
    return Object.entries(contents)
      .map(([txid, entry]) => {
        const feeSats = Math.round((entry.fees?.base ?? entry.fee ?? 0) * 1e8);
        return {
          txid,
          vsize: entry.vsize,
          feeSats,
          feeRate: entry.vsize > 0 ? feeSats / entry.vsize : 0,
          time: entry.time,
          depends: entry.depends ?? [],
        };
      })
      .sort((a, b) => b.feeRate - a.feeRate || a.time - b.time || a.txid.localeCompare(b.txid));
  }

  return { chainInfo, recentBlocks, transaction, output, block, headers, mempool };
}

/** The header fields of a REST block or header answer. */
function headerFields(h) {
  return {
    height: h.height,
    hash: h.hash,
    time: h.time,
    merkleroot: h.merkleroot,
    previous: h.previousblockhash ?? null,
    version: h.version,
    bits: h.bits,
    nonce: h.nonce,
  };
}

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (text) => new Uint8Array(text.match(/../g).map((b) => parseInt(b, 16)));

/** The P2WSH output script (`0020` + sha256) that locks to a witness script. */
export async function p2wshScriptHex(witnessScriptHex) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", fromHex(witnessScriptHex));
  return `0020${hex(digest)}`;
}
