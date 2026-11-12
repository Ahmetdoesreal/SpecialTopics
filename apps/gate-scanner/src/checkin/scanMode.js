// Continuous scanning (GATE-02): the camera keeps reading after each result,
// so a queue of guests can walk past without the operator touching the phone.
// The same QR text is handled once per window: a wallet screen held in front of
// the camera is not verified (or rejected as stale) again and again.

const SCAN_KEY = "campus-tickets-gate-scan";
export const REPEAT_WINDOW_MS = 10_000;

export function loadScanSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage?.getItem(SCAN_KEY) ?? "null");
    if (saved && typeof saved.continuous === "boolean")
      return { continuous: saved.continuous };
  } catch {
    // unreadable: default below
  }
  return { continuous: true };
}

export function saveScanSettings(settings, storage = globalThis.localStorage) {
  storage?.setItem(
    SCAN_KEY,
    JSON.stringify({ continuous: Boolean(settings.continuous) }),
  );
}

/** `accept(text)` is true the first time a text is seen within `windowMs`. */
export function createRepeatFilter({
  windowMs = REPEAT_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const seen = new Map();
  return function accept(text) {
    const at = now();
    for (const [key, when] of seen) if (at - when >= windowMs) seen.delete(key);
    if (seen.has(text)) return false;
    seen.set(text, at);
    return true;
  };
}

/** While a result is on screen, single-scan mode pauses the camera; continuous does not. */
export function scannerPaused({ continuous, showingResult }) {
  return !continuous && showingResult;
}
