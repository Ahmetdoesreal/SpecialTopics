// The resale rule of an event (PANEL-02): a ticket may change hands at most
// max_transfers times (3, fixed by the contract) for at most resale_cap. The
// organizer sets the cap as a share of the price or as an amount; the API stores
// the amount (minor units) and SHACL's ResaleRuleShape checks cap <= price.
import { formatMoney, parseMoney } from "../events/money.js";

export const RESALE_MODES = Object.freeze(["percent", "amount"]);
export const EVENT_INPUT_KEYS = Object.freeze([
  "name",
  "venue",
  "starts_at",
  "ends_at",
  "capacity",
  "price",
  "currency",
  "resale_cap",
]);

/** Cap in minor units for a rule, or {error} with a Turkish message. Percent rounds down. */
export function capFromRule({ mode, value }, price) {
  const text = (value ?? "").trim();
  if (!text) return { error: "Bir değer girin." };
  if (mode === "percent") {
    if (!/^\d{1,3}$/.test(text) || Number(text) > 100) {
      return { error: "Yüzde 0 ile 100 arasında bir tam sayı olmalıdır." };
    }
    return { cap: Math.floor((price * Number(text)) / 100) };
  }
  if (mode === "amount") {
    const cap = parseMoney(text);
    if (cap === null) return { error: "Geçerli bir tutar girin (ör. 250 veya 250,50)." };
    if (cap > price) return { error: "Yeniden satış üst sınırı fiyatı aşamaz." };
    return { cap };
  }
  return { error: "Kural türü seçin." };
}

/** The form values that show an existing cap: a whole percent if it is one, else the amount. */
export function ruleForCap(cap, price) {
  if (price > 0 && (cap * 100) % price === 0) {
    return { mode: "percent", value: String((cap * 100) / price) };
  }
  return { mode: "amount", value: formatMoney(cap).replace(".", ",") };
}

/** Share of the price, for display: 20000 of 25000 -> 80 (one decimal at most). */
export function capPercent(cap, price) {
  if (!(price > 0)) return 100;
  return Math.round((cap * 1000) / price) / 10;
}

/** The EventInput (PUT /events/{id} body) of an event, with `changes` applied. */
export function eventInput(event, changes = {}) {
  const merged = { ...event, ...changes };
  const input = {};
  for (const key of EVENT_INPUT_KEYS) {
    if (merged[key] !== undefined && merged[key] !== null) input[key] = merged[key];
  }
  return input;
}
