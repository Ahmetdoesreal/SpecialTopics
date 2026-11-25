// Offline ticket cache (WALLET-06).
//
// Concert halls and campus basements often have no signal. The wallet keeps the
// last ticket list it read for a key (tickets joined with their events), so the
// holder still sees their tickets and can check in: signing the gate's challenge
// needs only the key on the phone, never the API.
//
// The cache holds what GET /tickets and GET /events return (public data, no
// secret) in localStorage, one entry per holder key, versioned so a later shape
// can drop old entries. Forgetting the wallet clears every entry.

export const CACHE_VERSION = 1;
export const CACHE_PREFIX = "campus-tickets.wallet.tickets.";
export const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // older lists are dropped, not shown

const PUBKEY = /^0[23][0-9a-f]{64}$/;

function safeStorage(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null; // some browsers throw on access when storage is disabled
  }
}

/** A well-formed cached ticket: what TicketList needs to draw a card. */
function isTicket(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    typeof value.event_id === "string" &&
    typeof value.status === "string"
  );
}

/**
 * `storage`: a Web Storage (localStorage by default; tests pass their own).
 * `now()`: milliseconds, for `savedAt` and the age limit.
 */
export function createTicketCache({ storage, now = Date.now } = {}) {
  const store = safeStorage(storage);
  const keyFor = (publicKey) => `${CACHE_PREFIX}${publicKey}`;

  function remove(publicKey) {
    try {
      store?.removeItem(keyFor(publicKey));
    } catch {
      // nothing to do: an entry we cannot remove is also one we cannot read
    }
  }

  return {
    /** `{ tickets, savedAt }` saved for `publicKey`, or null (none, unreadable, too old). */
    read(publicKey) {
      if (!store || !PUBKEY.test(publicKey ?? "")) return null;
      let entry;
      try {
        entry = JSON.parse(store.getItem(keyFor(publicKey)) ?? "null");
      } catch {
        remove(publicKey);
        return null;
      }
      if (!entry) return null;
      const valid =
        entry.version === CACHE_VERSION &&
        entry.publicKey === publicKey &&
        Number.isFinite(entry.savedAt) &&
        Array.isArray(entry.tickets) &&
        entry.tickets.every(isTicket);
      if (!valid || now() - entry.savedAt > MAX_AGE_MS) {
        remove(publicKey);
        return null;
      }
      return { tickets: entry.tickets, savedAt: entry.savedAt };
    },

    /** Save `tickets` for `publicKey`; false when the browser refuses (quota, private mode). */
    write(publicKey, tickets) {
      if (!store || !PUBKEY.test(publicKey ?? "") || !Array.isArray(tickets)) return false;
      const entry = { version: CACHE_VERSION, publicKey, savedAt: now(), tickets };
      try {
        store.setItem(keyFor(publicKey), JSON.stringify(entry));
        return true;
      } catch {
        return false;
      }
    },

    remove,

    /** Remove every cached list (the wallet was forgotten on this device). */
    clearAll() {
      if (!store) return;
      try {
        const keys = [];
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i);
          if (key?.startsWith(CACHE_PREFIX)) keys.push(key);
        }
        for (const key of keys) store.removeItem(key);
      } catch {
        // storage became unavailable; nothing left we could read either
      }
    },
  };
}
