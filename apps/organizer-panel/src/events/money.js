// Money in the API is an integer in minor units (contracts/openapi.yaml: price,
// resale_cap). The form takes major units as text. Convert by string parsing,
// never through floating point (0.1 + 0.2 problems).

const MONEY = /^(\d{1,13})(?:[.,](\d{1,2}))?$/;

/** "250", "250.5", "250,50" -> 25000. Returns null for anything else. */
export function parseMoney(text) {
  if (typeof text !== "string") return null;
  const match = MONEY.exec(text.trim());
  if (!match) return null;
  const [, whole, fraction = ""] = match;
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

/** 25000 -> "250.00" */
export function formatMoney(minor) {
  if (!Number.isSafeInteger(minor) || minor < 0) {
    throw new Error(`formatMoney: expected a non-negative integer, got ${minor}`);
  }
  const whole = Math.floor(minor / 100);
  const fraction = String(minor % 100).padStart(2, "0");
  return `${whole}.${fraction}`;
}
