// The holder's collection (WALLET-15): tickets of past events, with whether they
// came and whether the ticket became a souvenir. Exported as a JSON file or
// shared as short text.
//
// What leaves the device is chosen on purpose: event, date, attendance,
// check-in time and whether the ticket was taken as a souvenir to the holder's
// own key (WALLET-14). No key, no holder pubkey, no outpoint. Ticket ids
// are left out unless the holder asks for them: a ticket id points at the
// chain, where the ticket's outputs, and so the wallet's key, can be looked up.
import { attendance, splitTickets } from "../tickets/pastTickets.js";

export const COLLECTION_FORMAT = "campus-tickets-collection/v1";

const DATE = new Intl.DateTimeFormat("tr-TR", { dateStyle: "medium", timeZone: "Europe/Istanbul" });
const ICON = { attended: "✓", missed: "–", void: "✕" };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The collection of `tickets` (all of the wallet's; only past events are kept), newest event first. */
export function buildCollection(tickets, { nowMs = Date.now(), includeTicketIds = false } = {}) {
  const { past } = splitTickets(tickets, nowMs);
  const items = past.map((ticket) => {
    const item = {
      event: {
        id: ticket.event.id ?? ticket.event_id,
        name: ticket.event.name,
        venue: ticket.event.venue ?? null,
        starts_at: ticket.event.starts_at,
        ends_at: ticket.event.ends_at,
      },
      attendance: attendance(ticket),
      checked_in_at: ticket.checked_in_at ?? null,
      kept_as_souvenir: Boolean(ticket.released_txid),
    };
    if (includeTicketIds) item.ticket_id = ticket.id;
    return item;
  });
  return {
    format: COLLECTION_FORMAT,
    exported_at: iso(nowMs),
    attended: items.filter((i) => i.attendance === "attended").length,
    items,
  };
}

/** Short text for a message or a post: one line per event. */
export function collectionText(collection) {
  const lines = collection.items.map((item) => {
    const where = item.event.venue ? ` · ${item.event.venue}` : "";
    const souvenir = item.kept_as_souvenir ? " · hatırası cüzdanımda" : "";
    return `${ICON[item.attendance] ?? "·"} ${item.event.name}${where} · ${DATE.format(new Date(item.event.starts_at))}${souvenir}`;
  });
  return [`Bilet koleksiyonum: ${collection.attended} etkinliğe katıldım.`, ...lines].join("\n");
}

export function collectionFilename(collection) {
  return `bilet-koleksiyonu-${collection.exported_at.slice(0, 10)}.json`;
}

export function collectionJson(collection) {
  return `${JSON.stringify(collection, null, 2)}\n`;
}

/** Save the JSON file through a temporary link (the browser's download). */
export function downloadCollection(collection, { document: doc = globalThis.document, URL: url = globalThis.URL } = {}) {
  const blob = new Blob([collectionJson(collection)], { type: "application/json" });
  const href = url.createObjectURL(blob);
  try {
    const link = doc.createElement("a");
    link.href = href;
    link.download = collectionFilename(collection);
    link.click();
  } finally {
    url.revokeObjectURL(href);
  }
}

/**
 * Share with the best the browser offers: the system share sheet with the file,
 * the share sheet with text only, or the clipboard. Returns "shared", "copied"
 * or "cancelled" (the holder closed the share sheet); throws when none works.
 */
export async function shareCollection(collection, { navigator: nav = globalThis.navigator, File: FileClass = globalThis.File } = {}) {
  const text = collectionText(collection);
  const title = "Bilet koleksiyonum";
  try {
    if (nav?.share) {
      const file =
        FileClass && new FileClass([collectionJson(collection)], collectionFilename(collection), { type: "application/json" });
      const withFile = file && nav.canShare?.({ files: [file] }) ? { files: [file] } : {};
      await nav.share({ title, text, ...withFile });
      return "shared";
    }
  } catch (error) {
    if (error?.name === "AbortError") return "cancelled";
    if (!nav?.clipboard?.writeText) throw error;
  }
  if (nav?.clipboard?.writeText) {
    await nav.clipboard.writeText(text);
    return "copied";
  }
  throw new Error("sharing is not available in this browser");
}
