// GATE-15: the gate checks a ticket on its own node, apart from the API.
//
// The wallet signs the outpoint that holds its ticket. The gate asks its own
// bitcoind (REST getutxos) whether that output is still unspent and, when the
// ticket list on this device has the ticket's witness script, whether the output
// really locks to it (P2WSH: 0020 + sha256(script)). The API's verdict stays the
// verdict; this line says whether the chain, read from another node, agrees.

import { p2wshScriptHex } from "@campus-tickets/ui";

/**
 * `{state, node, height, confirmations}` where state is
 * - `verified`: unspent, and locked to the ticket's witness script;
 * - `unspent`: unspent, but this device has no witness script to compare;
 * - `mismatch`: unspent, but locked to some other script;
 * - `missing`: spent, or never existed on this node;
 * - `unreachable`: the node did not answer.
 */
export async function checkOnChain({ nodeRest, nodeName, outpoint, witnessScriptHex = null }) {
  const base = { node: nodeName, height: null, confirmations: null };
  let output;
  try {
    output = await nodeRest.output(outpoint);
  } catch {
    return { ...base, state: "unreachable" };
  }
  if (!output.unspent) return { ...base, state: "missing" };
  const found = { ...base, height: output.height, confirmations: output.confirmations };
  if (!witnessScriptHex) return { ...found, state: "unspent" };
  const expected = await p2wshScriptHex(witnessScriptHex);
  return { ...found, state: output.scriptHex === expected ? "verified" : "mismatch" };
}

/** What the result screen says about the chain check. */
export const CHAIN_TEXT = Object.freeze({
  verified: "Zincirde doğrulandı",
  unspent: "Çıktı zincirde, harcanmamış",
  mismatch: "Zincirdeki çıktı bu bilete ait değil",
  missing: "Çıktı bu düğümde yok ya da harcanmış",
  unreachable: "Kapı düğümüne ulaşılamadı",
});

/**
 * GATE-17: a second opinion. The same check on a second node (another gate's, by
 * default gate-south), at the same time, so one node that is behind, forked or
 * lying cannot alone tell the gate a ticket is on the chain. The gate's own node
 * stays the main answer; `peer` says whether the second one agrees.
 */
export async function checkWithPeer({ nodeRest, nodeName, peer = null, outpoint, witnessScriptHex = null }) {
  const [own, other] = await Promise.all([
    checkOnChain({ nodeRest, nodeName, outpoint, witnessScriptHex }),
    peer ? checkOnChain({ nodeRest: peer.rest, nodeName: peer.name, outpoint, witnessScriptHex }) : null,
  ]);
  if (!other) return own;
  return { ...own, peer: { node: other.node, state: other.state, height: other.height, agrees: agreement(own, other) } };
}

/** `agree`, `disagree`, or `unknown` when either node did not answer. */
export function agreement(own, other) {
  if (own.state === "unreachable" || other.state === "unreachable") return "unknown";
  return own.state === other.state ? "agree" : "disagree";
}

/** The second node's line under the chain check. */
export function peerText(peer) {
  const who = `İkinci düğüm ${peer.node}`;
  if (peer.state === "unreachable") return `${who}: ulaşılamadı`;
  if (peer.agrees === "agree") return `${who}: aynı cevap · 2/2 düğüm`;
  if (peer.agrees === "unknown") return `${who}: ${CHAIN_TEXT[peer.state]}`;
  return `${who}: farklı cevap · ${CHAIN_TEXT[peer.state]}`;
}
