// Assignment history (PANEL-11): what this panel assigned, newest first, kept in
// localStorage so a refresh or the next shift still sees it. Entries hold only
// public data that is on chain anyway: ticket, buyer key, transaction, time and
// whether it came from a single or a CSV assignment. The chain and the API stay
// the source of truth; this is the operator's receipt list.

import { LOG_HEADER } from "./bulkCsv.js";

export const LOG_KEY = "campus-tickets-assign-log";
export const MAX_ENTRIES = 1000;

function store(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadLog(storage) {
  try {
    const entries = JSON.parse(store(storage)?.getItem(LOG_KEY) ?? "[]");
    return Array.isArray(entries) ? entries.filter((e) => e && typeof e.ticket_id === "string") : [];
  } catch {
    return [];
  }
}

/** Prepend entries ({event_id, ticket_id, holder_pubkey, txid, mode, at}); returns the new log. */
export function appendLog(entries, storage) {
  const next = [...entries, ...loadLog(storage)].slice(0, MAX_ENTRIES);
  try {
    store(storage)?.setItem(LOG_KEY, JSON.stringify(next));
  } catch {
    // Full or unavailable storage: the assignment itself already happened.
  }
  return next;
}

export function clearLog(storage) {
  try {
    store(storage)?.removeItem(LOG_KEY);
  } catch {
    // nothing to clear
  }
}

/** The log for one event as CSV (same columns the bulk import reads, plus details). */
export function logCsv(entries) {
  const lines = [LOG_HEADER];
  for (const e of entries) {
    const number = Number(e.ticket_id.split(":")[1]) + 1;
    lines.push([e.holder_pubkey, number, e.ticket_id, e.txid ?? "", e.mode, e.at].join(","));
  }
  return `${lines.join("\n")}\n`;
}
