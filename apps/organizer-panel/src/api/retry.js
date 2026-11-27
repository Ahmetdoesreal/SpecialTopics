// Which failures are worth trying again, and when (PANEL-06).
//
// services/api (API-06) already repeats what it safely can: store queries and
// node reads. What reaches the panel is what is left:
//
// - no answer at all (offline, proxy down): status 0;
// - 502/504 from a proxy, 503 store_unavailable: the service is having a moment;
// - 503 chain_outcome_unknown: an assignment was sent but the node never
//   answered. The API asks for the *same* request again; it resends the same
//   transaction, so a repeat never assigns twice.
//
// Reads (GET) are repeated by the HTTP client on their own. A write is repeated
// only when the organizer presses "try again" or, for an assignment whose
// outcome is unknown, after the Retry-After the API sent.

export const TRANSIENT_STATUSES = new Set([0, 502, 503, 504]);
export const OUTCOME_UNKNOWN = "chain_outcome_unknown";

/** Longest wait the panel honours from Retry-After; a longer one is shortened. */
export const MAX_RETRY_AFTER_MS = 30_000;

/** Whether trying the same request again later may work. */
export function isTransient(error) {
  if (!error) return false;
  if (error.problem?.code === "too_many_pages") return false;
  return TRANSIENT_STATUSES.has(error.status);
}

/** Whether the request may have been carried out although it failed. */
export function outcomeUnknown(error) {
  return error?.problem?.code === OUTCOME_UNKNOWN;
}

/**
 * Retry-After in milliseconds (delta-seconds or an HTTP date), or null.
 * `now()` is milliseconds, for the date form.
 */
export function parseRetryAfter(value, now = Date.now) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Math.min(Number(text) * 1000, MAX_RETRY_AFTER_MS);
  if (!/[A-Za-z]/.test(text)) return null; // an HTTP date names its day and month
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, at - now()), MAX_RETRY_AFTER_MS);
}

/** The wait the API asked for on this failure (ms), or null. */
export function retryAfterMs(error) {
  const value = error?.problem?.retry_after_ms;
  return Number.isFinite(value) ? value : null;
}

/**
 * Run `operation` and repeat it while it fails with a transient error.
 * Waits `baseMs * 2**n` (at most `maxMs`), or the server's Retry-After when it
 * sent one. `sleep(ms)` is injectable for tests.
 */
export async function withRetry(
  operation,
  { attempts = 3, baseMs = 300, maxMs = 3000, sleep = defaultSleep, shouldRetry = isTransient } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= attempts || !shouldRetry(error)) throw error;
      const asked = retryAfterMs(error);
      await sleep(asked ?? Math.min(maxMs, baseMs * 2 ** attempt));
    }
  }
  throw lastError;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
