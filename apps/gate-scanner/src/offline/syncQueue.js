// Sync queue (GATE-09): offline entries (GATE-08) go to POST /gate/sync once the
// API answers again.
//
// - One run at a time: a second call while a run is going returns the same run.
// - Up to `batchSize` entries (API limit 500) per request, oldest first.
// - The API's answer for each entry is stored with the entry in one transaction,
//   so a crash between batches loses nothing: unsent entries stay pending.
// - Sending again is safe: if the answer to a batch was lost (the connection
//   dropped after the API recorded it), the API says `already_synced` and names
//   the ticket's first entry, which tells this gate whether its entry is that one.
// - A network error or a 5xx stops the run and schedules a retry with backoff
//   (2 s, 4 s, ... up to 60 s). 401/403 (wrong gate token) and 422 stop it until
//   the operator acts: retrying would only be refused again.
import { ApiError, NetworkError } from "../api/gateApi.js";

export const SYNC_BATCH = 500;
export const RETRY_START_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

/** Wait before retry number `attempt` (1, 2, ...): doubles from 2 s, at most 60 s. */
export function retryDelay(attempt) {
  return Math.min(RETRY_MAX_MS, RETRY_START_MS * 2 ** Math.max(0, attempt - 1));
}

/** The request entry for a stored offline entry. */
export function syncEntry(stored) {
  return { response: stored.response, checked_in_at: stored.checked_in_at };
}

/**
 * What the API's answer means for this gate's entry. `already_synced` (a resend)
 * is turned into what the first send would have said: accepted when the
 * ticket's first entry is this one, duplicate otherwise.
 */
export function outcomeFor(stored, result) {
  const outcome = { result: result.result };
  for (const key of ["reason", "first_checkin_at", "first_gate_id", "superseded"]) {
    if (result[key] !== undefined) outcome[key] = result[key];
  }
  if (result.result === "already_synced") {
    const firstAt = result.first_checkin_at ? Math.floor(Date.parse(result.first_checkin_at) / 1000) : null;
    const ours = result.first_gate_id === stored.gate_id && firstAt === stored.checked_in_at;
    outcome.result = ours ? "accepted" : "duplicate";
    outcome.resent = true;
  }
  return outcome;
}

function failureKind(error) {
  if (error instanceof NetworkError) return "network";
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "auth";
    if (error.status >= 500) return "server";
    return "refused";
  }
  return error?.name === "TicketStoreError" ? "store" : "other";
}

const RETRIED = new Set(["network", "server"]);

/**
 * A queue for one event and gate. `store` is the ticket store (pendingEntries,
 * recordOutcomes), `api` the gate API client (syncCheckins). `schedule(fn, ms)`
 * and `cancel(handle)` default to setTimeout/clearTimeout; `onChange(state)`
 * hears every change of state:
 *   { status: "idle"|"syncing"|"waiting"|"stopped", sent, lastSyncAt, error, retryAt, attempt }
 * (`sent`: entries answered by the API since the queue was made).
 */
export function createSyncQueue({
  api,
  store,
  eventId,
  gateId,
  batchSize = SYNC_BATCH,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
  onChange = () => {},
}) {
  let state = { status: "idle", sent: 0, lastSyncAt: null, error: null, retryAt: null, attempt: 0 };
  let running = null;
  let timer = null;
  let closed = false;

  const set = (next) => {
    state = { ...state, ...next };
    onChange(state);
  };

  function clearTimer() {
    if (timer !== null) cancel(timer);
    timer = null;
  }

  async function sendAll() {
    for (;;) {
      const pending = (await store.pendingEntries(eventId)).slice(0, batchSize);
      if (pending.length === 0) return;
      const answer = await api.syncCheckins({ eventId, gateId, entries: pending.map(syncEntry) });
      const results = Array.isArray(answer?.results) ? answer.results : [];
      const outcomes = pending.flatMap((stored, index) => {
        const result = results.find((r) => r.index === index);
        return result ? [{ ticket_id: stored.ticket_id, nonce: stored.response.nonce, outcome: outcomeFor(stored, result) }] : [];
      });
      if (outcomes.length > 0) {
        await store.recordOutcomes(eventId, outcomes);
        set({ sent: state.sent + outcomes.length }); // counted even if a later batch fails
      }
      // An answer that leaves entries out would send them forever: retry later instead.
      if (outcomes.length < pending.length) throw new ApiError(502, { detail: "sync answer without every result" });
      if (closed) return;
    }
  }

  async function runOnce() {
    clearTimer();
    set({ status: "syncing", error: null, retryAt: null });
    try {
      await sendAll();
      set({ status: "idle", lastSyncAt: new Date(now()).toISOString(), attempt: 0 });
    } catch (error) {
      const kind = failureKind(error);
      if (RETRIED.has(kind) && !closed) {
        const attempt = state.attempt + 1;
        const delay = retryDelay(attempt);
        timer = schedule(() => {
          timer = null;
          sync();
        }, delay);
        set({ status: "waiting", error: { kind, status: error.status ?? null }, attempt, retryAt: now() + delay });
      } else {
        set({ status: "stopped", error: { kind, status: error.status ?? null }, retryAt: null });
      }
    }
    return state;
  }

  /** Send every pending entry now (or join the run in progress). */
  function sync() {
    if (closed) return Promise.resolve(state);
    if (!running) {
      running = runOnce().finally(() => {
        running = null;
      });
    }
    return running;
  }

  return {
    sync,
    getState: () => state,
    /** Stop retrying (the screen is gone). A run in progress finishes its batch. */
    close() {
      closed = true;
      clearTimer();
    },
  };
}
