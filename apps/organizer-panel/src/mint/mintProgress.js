// Mint progress derived from the contract's Event (status + mint_txid).

/** contracts/bitcoin-params.json ticket_output_value_sat (checked by tests). */
export const TICKET_OUTPUT_SAT = 1000;

export const MINT_STAGES = Object.freeze(["pending", "broadcast", "confirmed"]);

export const STAGE_LABELS = Object.freeze({
  pending: "İstek alındı",
  broadcast: "İşlem ağa gönderildi",
  confirmed: "Biletler zincirde onaylandı",
});

/**
 * Stage of a mint, from the event as the API returns it. `started` tells a
 * failed mint (back to draft after we started it) from one never started.
 */
export function mintStage(event, { started = false } = {}) {
  if (!event) return "idle";
  if (event.status === "minted" || event.status === "finished") return "confirmed";
  if (event.status === "minting") return event.mint_txid ? "broadcast" : "pending";
  return started ? "failed" : "idle";
}

/** 0-100 for the progress bar. */
export function stagePercent(stage) {
  const index = MINT_STAGES.indexOf(stage);
  return index < 0 ? 0 : Math.round(((index + 1) / MINT_STAGES.length) * 100);
}

/** Satoshis locked in ticket outputs (fees not included). */
export function mintOutputSats(capacity) {
  return capacity * TICKET_OUTPUT_SAT;
}

export function formatSats(sats) {
  return `${new Intl.NumberFormat("tr-TR").format(sats)} sat`;
}
