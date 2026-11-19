// The organizer token for the reports screen: the same key as the organizer
// panel (API-13), kept in sessionStorage so it is gone when the tab closes.

export const TOKEN_KEY = "campus-tickets-organizer-token";

function store(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeToken(text) {
  const token = (text ?? "").trim();
  if (!token || token.length > 512 || /\s/.test(token)) return null;
  return token;
}

export function loadToken(storage) {
  try {
    return normalizeToken(store(storage)?.getItem(TOKEN_KEY));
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
    // Works for this page; it is just not remembered.
  }
}

/** Where the screen finds services/api; "sample" shows the built-in sample report. */
export function reportSource(env = import.meta.env ?? {}) {
  const value = (env.VITE_CAMPUS_TICKETS_API ?? "").trim();
  return value || "/api";
}
