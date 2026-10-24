// IndexedDB copy of the gate ticket lists (one per event), for offline checks.
// A new download replaces the event's list in a single transaction, so the
// gate never sees half of an old list mixed with half of a new one.

export const DB_NAME = "campus-tickets-gate";
export const DB_VERSION = 1;
const LISTS = "lists"; // key event_id -> { event_id, generated_at, block_height, downloaded_at, count }
const TICKETS = "tickets"; // key [event_id, ticket_id]; index by [event_id, outpoint]
const BY_OUTPOINT = "by_outpoint";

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
