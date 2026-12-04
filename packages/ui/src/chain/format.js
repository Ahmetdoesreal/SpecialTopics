// MODEL-16: how chain data reads in every app. Turkish copy, one format.

/** Confirmations after which a transaction counts as final (Bitcoin Design Guide). */
export const FINAL_CONFIRMATIONS = 6;

/** `abcd1234…wxyz7890`: the start and end of a hash, so two can still be told apart. */
export function shortHash(hash, head = 8, tail = 8) {
  if (typeof hash !== "string") return "";
  const [id, vout] = hash.split(":");
  const short = id.length <= head + tail + 1 ? id : `${id.slice(0, head)}…${id.slice(-tail)}`;
  return vout === undefined ? short : `${short}:${vout}`;
}

/**
 * Where a transaction stands: `unknown` (not read yet), `pending` (in the mempool),
 * `confirming` (1 to 5 blocks) or `final` (6 or more).
 */
export function confirmationState(confirmations) {
  if (confirmations === null || confirmations === undefined || Number.isNaN(confirmations)) {
    return { state: "unknown", label: "Zincir okunmadı" };
  }
  if (confirmations <= 0) return { state: "pending", label: "Blok bekliyor" };
  if (confirmations < FINAL_CONFIRMATIONS) {
    return { state: "confirming", label: `${confirmations}/${FINAL_CONFIRMATIONS} onay` };
  }
  return { state: "final", label: `${confirmations} onay · kesin` };
}

/** Confirmations of something mined at `height` when the tip is `tip` (0 if not mined). */
export function confirmationsAt(height, tip) {
  if (!Number.isInteger(height) || height <= 0 || !Number.isInteger(tip)) return 0;
  return Math.max(0, tip - height + 1);
}

/** `45 sn`, `12 dk`, `3 sa`, `2 gün`: how long ago a block was found. */
export function formatAge(unixSeconds, nowMs = Date.now()) {
  const seconds = Math.max(0, Math.round(nowMs / 1000 - unixSeconds));
  if (seconds < 60) return `${seconds} sn`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} dk`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} sa`;
  return `${Math.floor(seconds / 86400)} gün`;
}

const NUMBER = new Intl.NumberFormat("tr-TR");

/** `1.234.567` in Turkish grouping; used for heights, sats and counts. */
export function formatNumber(value) {
  return Number.isFinite(value) ? NUMBER.format(value) : "—";
}

/** `1.000 sat`. */
export function formatSats(value) {
  return `${formatNumber(value)} sat`;
}

export const NETWORK_LABELS = Object.freeze({
  main: "Bitcoin ana ağ",
  test: "Testnet",
  testnet4: "Testnet4",
  signet: "Signet",
  regtest: "Regtest",
  mock: "Test zinciri",
});

export function networkLabel(network) {
  return NETWORK_LABELS[network] ?? network ?? "Bilinmeyen ağ";
}
