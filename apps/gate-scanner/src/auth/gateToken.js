// The gate device token (API-13: `python -m campus_tickets_api.auth new gate <gate_id>`).
// A gate phone is a dedicated device, so the token stays in localStorage across
// restarts; "Anahtarı sil" removes it. The token is bound to one gate id: the
// API answers 403 when this device asks for another gate's challenge.

export const TOKEN_KEY = "campus-tickets-gate-token";
const MAX_TOKEN = 512;

function store(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Trimmed token, or null when it cannot be one (empty, whitespace inside, too long). */
export function normalizeToken(value) {
  const token = typeof value === "string" ? value.trim() : "";
  if (!token || token.length > MAX_TOKEN || /\s/.test(token)) return null;
  return token;
}

export function loadToken(storage) {
  try {
    return normalizeToken(store(storage)?.getItem(TOKEN_KEY) ?? "");
  } catch {
    return null;
  }
}

export function saveToken(token, storage) {
  try {
    const target = store(storage);
    if (token) target?.setItem(TOKEN_KEY, token);
    else target?.removeItem(TOKEN_KEY);
  } catch {
    // Works for this page; it just is not remembered.
  }
}

/** "abcd…wxyz" so the operator can tell which token is set without showing it. */
export function maskToken(token) {
  if (!token) return "";
  return token.length <= 8 ? "•".repeat(token.length) : `${token.slice(0, 4)}…${token.slice(-4)}`;
}
