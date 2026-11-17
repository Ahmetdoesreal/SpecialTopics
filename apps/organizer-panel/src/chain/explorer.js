// Signet explorer links for transaction ids (PANEL-05).
//
// VITE_SIGNET_EXPLORER is the URL prefix a txid is appended to; the default is
// mempool.space's signet explorer. "none" turns links off (regtest: no public
// explorer knows those transactions).

export const DEFAULT_EXPLORER = "https://mempool.space/signet/tx/";
const TXID = /^[0-9a-f]{64}$/;

/** The configured prefix, or null when links are off. */
export function explorerBase(env = import.meta.env ?? {}) {
  const value = (env.VITE_SIGNET_EXPLORER ?? "").trim();
  if (value.toLowerCase() === "none") return null;
  if (!value) return DEFAULT_EXPLORER;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  } catch {
    return null;
  }
  return value.endsWith("/") ? value : `${value}/`;
}

export function isTxid(value) {
  return typeof value === "string" && TXID.test(value);
}

/** Explorer URL of `txid`, or null (no explorer, or not a txid). */
export function explorerTxUrl(txid, base = explorerBase()) {
  if (!base || !isTxid(txid)) return null;
  return `${base}${txid}`;
}

/** "a1b2c3d4…e5f6a7b8" for showing a txid in a narrow column. */
export function shortTxid(txid) {
  return isTxid(txid) ? `${txid.slice(0, 8)}…${txid.slice(-8)}` : String(txid ?? "");
}

/** The txid part of "txid:vout". */
export function txidOf(outpoint) {
  return typeof outpoint === "string" ? outpoint.split(":")[0] : null;
}
