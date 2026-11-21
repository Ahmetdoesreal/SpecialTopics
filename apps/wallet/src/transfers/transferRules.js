/**
 * What the wallet checks before asking for a transfer: the same resale rules
 * services/api enforces (API-07), so the holder sees the problem while typing.
 * The server stays the authority; its 422 `rule_violation` codes map to the
 * same texts.
 */

export const MAX_TRANSFERS = 3;

const PUBKEY = /^0[23][0-9a-f]{64}$/;
const MONEY = /^(\d{1,13})(?:[.,](\d{1,2}))?$/;

export const RULE_TEXT = Object.freeze({
  ticket_used: "Bu bilet kapıda kullanıldı; devredilemez.",
  ticket_void: "Bu bilet geçersiz; devredilemez.",
  ticket_released: "Bu bilet hatıra olarak cüzdanınıza alındı; devredilemez.",
  ticket_unassigned: "Bu bilet henüz size atanmamış.",
  max_transfers_reached: "Bu bilet en çok 3 kez devredilebilir; hakkı doldu.",
  price_above_resale_cap: "Fiyat, etkinliğin yeniden satış üst sınırını aşıyor.",
  price_above_original: "Fiyat, biletin ilk satış fiyatını aşamaz.",
  same_holder: "Bu anahtar zaten sizin; alıcının anahtarını girin.",
  transfer_pending: "Bu bilet için bekleyen bir devir isteği var.",
  invalid_pubkey: "Bu bir cüzdan anahtarı değil. Anahtar 02 veya 03 ile başlayan 66 karakterdir.",
  invalid_money: "Fiyatı 250 veya 250,50 biçiminde yazın.",
  required: "Bu alan gerekli.",
});

/** "250", "250,5", "250.50" -> minor units (25050); null for anything else. */
export function parseMoney(text) {
  if (typeof text !== "string") return null;
  const match = MONEY.exec(text.trim());
  if (!match) return null;
  const [, whole, fraction = ""] = match;
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

export function formatMoney(minor, currency) {
  return new Intl.NumberFormat("tr-TR", { style: "currency", currency }).format(minor / 100);
}

/** The recipient key as typed or scanned: trimmed and lower-cased. */
export function normalizeKey(text) {
  return typeof text === "string" ? text.trim().toLowerCase() : "";
}

export function transfersLeft(ticket, event) {
  const limit = event?.max_transfers ?? MAX_TRANSFERS;
  return Math.max(0, limit - (ticket.transfer_count ?? 0));
}

/** Why this ticket cannot be offered at all (null when it can). */
export function ticketBlock(ticket, event) {
  if (ticket.status === "used" || ticket.checked_in_at) return "ticket_used";
  if (ticket.status === "void") return "ticket_void";
  if (ticket.released_txid) return "ticket_released";
  if (ticket.status !== "assigned") return "ticket_unassigned";
  if (transfersLeft(ticket, event) === 0) return "max_transfers_reached";
  return null;
}

/**
 * Field errors for the form: { to_pubkey?: code, price?: code }, and the parsed
 * body when there are none.
 */
export function checkTransferForm({ keyText, priceText }, ticket, event) {
  const errors = {};
  const toPubkey = normalizeKey(keyText);
  if (!toPubkey) errors.to_pubkey = "required";
  else if (!PUBKEY.test(toPubkey)) errors.to_pubkey = "invalid_pubkey";
  else if (toPubkey === ticket.holder_pubkey) errors.to_pubkey = "same_holder";

  const price = parseMoney(priceText ?? "");
  if (!(priceText ?? "").trim()) errors.price = "required";
  else if (price === null) errors.price = "invalid_money";
  else if (event && price > event.resale_cap) errors.price = "price_above_resale_cap";
  else if (event && price > event.price) errors.price = "price_above_original";

  const ok = Object.keys(errors).length === 0;
  return ok ? { ok, errors, body: { to_pubkey: toPubkey, price } } : { ok, errors };
}

/** Turn an ApiError from POST /transfers into texts per field ("" = the whole request). */
export function serverErrors(error) {
  const problem = error?.problem;
  if (!problem) return null;
  if (problem.code === "transfer_pending") return { "": RULE_TEXT.transfer_pending };
  const found = {};
  for (const item of problem.errors ?? []) {
    const field = item.field?.replace(/^\//, "") ?? "";
    found[field] ??= RULE_TEXT[item.code] ?? item.message;
  }
  return Object.keys(found).length > 0 ? found : { "": problem.detail ?? problem.title };
}
