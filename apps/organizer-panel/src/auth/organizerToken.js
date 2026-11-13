// The organizer device token (API-13: `python -m campus_tickets_api.auth new
// organizer <device>`). Kept in sessionStorage: it is gone when the browser tab
// closes, so a shared club laptop does not keep the key around.

export const TOKEN_KEY = "campus-tickets-organizer-token";

/** Where the panel finds services/api: VITE_CAMPUS_TICKETS_API ("mock" for the in-memory API). */
export function defaultApiUrl(env = import.meta.env ?? {}) {
  const value = (env.VITE_CAMPUS_TICKETS_API ?? "").trim();
  return value || "/api";
}

function sessionStore(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null; // storage disabled (privacy mode, sandboxed frame)
  }
}

export function loadToken(storage) {
  try {
    return sessionStore(storage)?.getItem(TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function saveToken(token, storage) {
  try {
    const store = sessionStore(storage);
    if (token) store?.setItem(TOKEN_KEY, token);
    else store?.removeItem(TOKEN_KEY);
  } catch {
    // The token still works for this page; it just is not remembered.
  }
}

/** Trimmed token, or null when it cannot be one (empty, spaces inside, too long). */
export function normalizeToken(text) {
  const token = (text ?? "").trim();
  if (!token || token.length > 512 || /\s/.test(token)) return null;
  return token;
}

/** "…a1b2": enough to tell two keys apart without showing the secret. */
export function maskToken(token) {
  return token ? `…${token.slice(-4)}` : "";
}
