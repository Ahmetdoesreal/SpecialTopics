// Entry counter and recent entries of this gate (GATE-11).
//
// Kept on the device, per event and gate, so a reload or a lost connection does
// not reset the count. Only verdicts are recorded (a ticket let in or refused),
// not unreadable QRs or network errors. An entry holds the ticket id (an
// outpoint), the time and the reason: no wallet key and nothing personal.

export const RECENT_LIMIT = 20;
const PREFIX = "campus-tickets-gate-entries:";
const RESULTS = new Set(["accepted", "rejected"]);

export function entryKey(eventId, gateId) {
  return `${PREFIX}${eventId}/${gateId}`;
}

export function emptyLog() {
  return { accepted: 0, rejected: 0, offline: 0, recent: [] };
}

const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);

function validEntry(entry) {
  return (
    entry &&
    RESULTS.has(entry.result) &&
    Number.isFinite(entry.at) &&
    (entry.ticketId === null || typeof entry.ticketId === "string") &&
    (entry.reason === null || typeof entry.reason === "string")
  );
}

export function loadEntryLog(storage, eventId, gateId) {
  try {
    const saved = JSON.parse(storage?.getItem(entryKey(eventId, gateId)) ?? "null");
    if (!saved || typeof saved !== "object") return emptyLog();
    return {
      accepted: count(saved.accepted),
      rejected: count(saved.rejected),
      offline: count(saved.offline),
      recent: Array.isArray(saved.recent) ? saved.recent.filter(validEntry).slice(0, RECENT_LIMIT) : [],
    };
  } catch {
    return emptyLog();
  }
}

export function saveEntryLog(storage, eventId, gateId, log) {
  try {
    storage?.setItem(entryKey(eventId, gateId), JSON.stringify(log));
  } catch {
    // a full or blocked storage must not stop the gate; the count lives on in memory
  }
}

export function clearEntryLog(storage, eventId, gateId) {
  try {
    storage?.removeItem?.(entryKey(eventId, gateId));
  } catch {
    // ignore
  }
  return emptyLog();
}

/**
 * The log after one verdict, newest entry first. `verdict` is the check-in
 * screen's result ({kind: "accepted"|"rejected", ticketId, reason, offline});
 * anything else (unreadable QR, network or token errors) leaves the log as is.
 */
export function recordEntry(log, verdict, atMs) {
  if (!verdict || !RESULTS.has(verdict.kind)) return log;
  const entry = {
    at: atMs,
    result: verdict.kind,
    ticketId: verdict.ticketId ?? null,
    reason: verdict.kind === "rejected" ? (verdict.reason ?? null) : null,
    offline: Boolean(verdict.offline),
  };
  return {
    accepted: log.accepted + (verdict.kind === "accepted" ? 1 : 0),
    rejected: log.rejected + (verdict.kind === "rejected" ? 1 : 0),
    offline: log.offline + (entry.offline ? 1 : 0),
    recent: [entry, ...log.recent].slice(0, RECENT_LIMIT),
  };
}

/** Accepted entries in the last `windowMs` (default 15 minutes): the gate's pace. */
export function recentRate(log, nowMs, windowMs = 15 * 60_000) {
  return log.recent.filter((e) => e.result === "accepted" && nowMs - e.at >= 0 && nowMs - e.at < windowMs).length;
}

/** "ab12cd34…:3" for a "txid:vout" ticket id; the operator compares it with the wallet. */
export function shortTicket(ticketId) {
  if (!ticketId) return "—";
  const [txid, vout] = String(ticketId).split(":");
  return vout === undefined ? `${txid.slice(0, 8)}…` : `${txid.slice(0, 8)}…:${vout}`;
}
