/**
 * The buyer's wallet shows its holder key as a QR code holding the bare
 * compressed public key (66 hex characters, WALLET-01). The panel accepts the
 * same text scanned or pasted, tolerating case and surrounding whitespace.
 */
const PUBKEY = /^0[23][0-9a-f]{64}$/;

export const KEY_ERRORS = Object.freeze({
  empty: "Alıcının cüzdan anahtarını okutun veya yapıştırın.",
  uncompressed: "Bu sıkıştırılmamış bir anahtar (04…). Cüzdandaki bilet anahtarı QR'ını okutun.",
  invalid: "Bu bir cüzdan anahtarı değil. Anahtar 02 veya 03 ile başlayan 66 karakterdir.",
});

/** { ok: true, key } with the canonical lower-case key, or { ok: false, error }. */
export function parseHolderKey(text) {
  const key = typeof text === "string" ? text.trim().toLowerCase() : "";
  if (!key) return { ok: false, error: "empty" };
  if (PUBKEY.test(key)) return { ok: true, key };
  if (/^04[0-9a-f]{128}$/.test(key)) return { ok: false, error: "uncompressed" };
  return { ok: false, error: "invalid" };
}

/** "02abcd…ef12" for showing a key without its 66 characters. */
export function shortKey(key) {
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** Ticket number for people: the mint output's vout + 1. */
export function ticketNumber(ticket) {
  return Number(ticket.id.split(":")[1]) + 1;
}
