// IndexedDB copy of the gate ticket lists (one per event), for offline checks.
// A new download replaces the event's list in a single transaction, so the
// gate never sees half of an old list mixed with half of a new one.
//
// Version 2 (GATE-08) adds the gate's own records for offline entries:
//   used    [event_id, ticket_id] -> { at, gate_id, synced }  first entry wins
//   nonces  [event_id, nonce]     -> { at }                   each answered once
// Both are written with add(), which fails on an existing key inside the
// transaction, so two scans racing for one ticket or nonce cannot both win.
//
// Version 3 (GATE-09) keeps, with each offline entry, what POST /gate/sync needs
// and what it answered:
//   response       the wallet's signed answer, as scanned
//   checked_in_at  Unix seconds of the entry (the gate's clock)
//   outcome        null until synced; then { result, reason?, first_checkin_at?,
//                  first_gate_id?, superseded? } from the API
// Entries saved by version 2 have no response; they stay on the device and are
// listed as not sendable.

export const DB_NAME = "campus-tickets-gate";
export const DB_VERSION = 3;
const LISTS = "lists"; // key event_id -> { event_id, generated_at, block_height, downloaded_at, count }
const TICKETS = "tickets"; // key [event_id, ticket_id]; index by [event_id, outpoint]
const BY_OUTPOINT = "by_outpoint";
const USED = "used";
const NONCES = "nonces";

export class TicketStoreError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "TicketStoreError";
  }
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(indexedDB, name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LISTS)) db.createObjectStore(LISTS, { keyPath: "event_id" });
      if (!db.objectStoreNames.contains(TICKETS)) {
        const tickets = db.createObjectStore(TICKETS, { keyPath: ["event_id", "ticket_id"] });
        tickets.createIndex(BY_OUTPOINT, ["event_id", "outpoint"], { unique: true });
      }
      if (!db.objectStoreNames.contains(USED)) db.createObjectStore(USED, { keyPath: ["event_id", "ticket_id"] });
      if (!db.objectStoreNames.contains(NONCES)) db.createObjectStore(NONCES, { keyPath: ["event_id", "nonce"] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("database upgrade blocked by another tab"));
  });
}

/**
 * Open the gate's ticket store. Pass `indexedDB` and `IDBKeyRange` to use
 * another implementation (tests use fake-indexeddb).
 */
export async function openTicketStore({
  indexedDB = globalThis.indexedDB,
  IDBKeyRange: KeyRange = globalThis.IDBKeyRange,
  name = DB_NAME,
} = {}) {
  if (!indexedDB || !KeyRange) throw new TicketStoreError("IndexedDB is not available in this browser");
  // Every key of an event: [event_id] sorts before [event_id, anything], and an
  // array sorts after every string, so [event_id, []] bounds the event's tickets.
  const eventRange = (eventId) => KeyRange.bound([eventId], [eventId, []]);
  let db;
  try {
    db = await openDatabase(indexedDB, name);
  } catch (error) {
    throw new TicketStoreError("could not open ticket storage", error);
  }

  async function run(stores, mode, action) {
    try {
      const tx = db.transaction(stores, mode);
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
      const [result] = await Promise.all([action(tx), done]);
      return result;
    } catch (error) {
      throw new TicketStoreError(`ticket storage ${mode} failed`, error);
    }
  }

  /** Offline entries of the event, oldest first (to report to the API later). */
  async function listUsed(eventId) {
    const all = await run([USED], "readonly", (tx) => promisify(tx.objectStore(USED).getAll(eventRange(eventId))));
    return all.map(stripEvent).sort((a, b) => a.at.localeCompare(b.at) || a.ticket_id.localeCompare(b.ticket_id));
  }

  return {
    /** Replace the event's list with `list` (already checked); returns its summary. */
    async replaceList(list, downloadedAt = new Date()) {
      const meta = {
        event_id: list.event_id,
        generated_at: list.generated_at,
        block_height: list.block_height ?? null,
        downloaded_at: downloadedAt.toISOString(),
        count: list.tickets.length,
      };
      await run([LISTS, TICKETS], "readwrite", async (tx) => {
        const tickets = tx.objectStore(TICKETS);
        await promisify(tickets.delete(eventRange(list.event_id)));
        await Promise.all(
          list.tickets.map((ticket) => promisify(tickets.put({ ...ticket, event_id: list.event_id }))),
        );
        await promisify(tx.objectStore(LISTS).put(meta));
      });
      return meta;
    },
    /** Summary of the stored list for the event, or null if none was downloaded. */
    async getList(eventId) {
      const meta = await run([LISTS], "readonly", (tx) => promisify(tx.objectStore(LISTS).get(eventId)));
      return meta ?? null;
    },
    async getTicket(eventId, ticketId) {
      const found = await run([TICKETS], "readonly", (tx) =>
        promisify(tx.objectStore(TICKETS).get([eventId, ticketId])),
      );
      return found ? stripEvent(found) : null;
    },
    /** The ticket currently held in `outpoint`, or null. */
    async findByOutpoint(eventId, outpoint) {
      const found = await run([TICKETS], "readonly", (tx) =>
        promisify(tx.objectStore(TICKETS).index(BY_OUTPOINT).get([eventId, outpoint])),
      );
      return found ? stripEvent(found) : null;
    },
    async count(eventId) {
      return run([TICKETS], "readonly", (tx) => promisify(tx.objectStore(TICKETS).count(eventRange(eventId))));
    },
    /**
     * Record an offline entry. { accepted: true, entry } for the first scan of
     * the ticket; { accepted: false, first } with the earlier entry otherwise.
     */
    async markUsed(eventId, ticketId, { at, gateId, response = null }) {
      const entry = {
        event_id: eventId,
        ticket_id: ticketId,
        at,
        gate_id: gateId,
        synced: false,
        response,
        checked_in_at: Number.isFinite(Date.parse(at)) ? Math.floor(Date.parse(at) / 1000) : null,
        outcome: null,
      };
      try {
        await run([USED], "readwrite", (tx) => promisify(tx.objectStore(USED).add(entry)));
        return { accepted: true, entry: stripEvent(entry) };
      } catch (error) {
        if (error.cause?.name !== "ConstraintError") throw error;
        const first = await run([USED], "readonly", (tx) =>
          promisify(tx.objectStore(USED).get([eventId, ticketId])),
        );
        return { accepted: false, first: stripEvent(first) };
      }
    },
    async getUsed(eventId, ticketId) {
      const found = await run([USED], "readonly", (tx) => promisify(tx.objectStore(USED).get([eventId, ticketId])));
      return found ? stripEvent(found) : null;
    },
    /** Offline entries of the event, oldest first (to report to the API later). */
    listUsed,
    /** Offline entries not yet synced that can be sent (they carry the signed answer), oldest first. */
    async pendingEntries(eventId) {
      const used = await listUsed(eventId);
      return used.filter((entry) => !entry.synced && entry.response);
    },
    /**
     * Store the API's answers: `outcomes` is [{ ticket_id, nonce, outcome }].
     * One transaction; an entry whose nonce differs (replaced meanwhile) is left alone.
     */
    async recordOutcomes(eventId, outcomes) {
      return run([USED], "readwrite", async (tx) => {
        const used = tx.objectStore(USED);
        let stored = 0;
        for (const { ticket_id: ticketId, nonce, outcome } of outcomes) {
          const entry = await promisify(used.get([eventId, ticketId]));
          if (!entry || entry.response?.nonce !== nonce) continue;
          await promisify(used.put({ ...entry, synced: true, outcome }));
          stored += 1;
        }
        return stored;
      });
    },
    /** What the sync screen shows: counts and the entries the API did not count as first. */
    async syncSummary(eventId) {
      const used = await listUsed(eventId);
      const summary = { pending: 0, unsendable: 0, synced: 0, conflicts: [] };
      for (const entry of used) {
        if (!entry.synced) {
          if (entry.response) summary.pending += 1;
          else summary.unsendable += 1;
          continue;
        }
        summary.synced += 1;
        const result = entry.outcome?.result;
        if (result === "duplicate" || result === "rejected" || entry.outcome?.superseded) {
          summary.conflicts.push(entry);
        }
      }
      return summary;
    },
    async countUsed(eventId) {
      return run([USED], "readonly", (tx) => promisify(tx.objectStore(USED).count(eventRange(eventId))));
    },
    /** True the first time a nonce is answered at this gate, false after. */
    async consumeNonce(eventId, nonce, nowMs = Date.now()) {
      try {
        await run([NONCES], "readwrite", (tx) =>
          promisify(tx.objectStore(NONCES).add({ event_id: eventId, nonce, at: nowMs })),
        );
        return true;
      } catch (error) {
        if (error.cause?.name === "ConstraintError") return false;
        throw error;
      }
    },
    /** Remove the event's list (e.g. after the event). */
    async removeList(eventId) {
      await run([LISTS, TICKETS], "readwrite", (tx) =>
        Promise.all([
          promisify(tx.objectStore(TICKETS).delete(eventRange(eventId))),
          promisify(tx.objectStore(LISTS).delete(eventId)),
        ]),
      );
    },
    close() {
      db.close();
    },
  };
}

function stripEvent(stored) {
  const ticket = { ...stored };
  delete ticket.event_id;
  return ticket;
}
