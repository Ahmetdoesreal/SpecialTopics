// WALLET-23: the last proof this device saw, kept for when the node is out of reach.
//
// At the door the phone may have no connection. The wallet keeps, per ticket
// output, the last answer its node gave (block, confirmations, tip) and, once
// the holder has run "Kendin doğrula", what the device itself checked (Merkle
// path and headers). It is shown, dated, only while the node does not answer.

const PREFIX = "campus-tickets-wallet-proof:";

export function loadProof(storage, outpoint) {
  try {
    const raw = storage?.getItem(PREFIX + outpoint);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Merges `entry` into what is kept for `outpoint`; storage errors are ignored. */
export function saveProof(storage, outpoint, entry) {
  try {
    const next = { ...(loadProof(storage, outpoint) ?? {}), ...entry };
    storage?.setItem(PREFIX + outpoint, JSON.stringify(next));
    return next;
  } catch {
    return null;
  }
}

/** "12 dk önce" style age from a millisecond timestamp. */
function ago(atMs, nowMs) {
  const s = Math.max(0, Math.round((nowMs - atMs) / 1000));
  if (s < 60) return `${s} sn önce`;
  if (s < 3600) return `${Math.floor(s / 60)} dk önce`;
  if (s < 86400) return `${Math.floor(s / 3600)} sa önce`;
  return `${Math.floor(s / 86400)} gün önce`;
}

/** What the wallet says about a kept proof while its node is out of reach. */
export function cachedText(cached, nowMs = Date.now()) {
  if (!cached?.seen) return null;
  const { height, confirmations, node, at } = cached.seen;
  let text = `Son doğrulama ${ago(at, nowMs)}: blok ${height}, ${confirmations} onay (${node})`;
  if (cached.checked && cached.checked.height === height) {
    text += ` · Merkle yolu ve ${cached.checked.count} başlık bu cihazda denetlendi`;
  }
  return text;
}
