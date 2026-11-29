// Filters for the event list and an event's tickets (PANEL-09). Pure functions.
import { ticketNumber } from "../assign/holderKey.js";

/**
 * Text for searching: Turkish lower case (İ → i, I → ı), then without accents,
 * and ı as i, so "senlik", "ŞENLİK" and "Şenlik" all find "Bahar Şenliği".
 */
export function fold(text) {
  return String(text ?? "")
    .toLocaleLowerCase("tr-TR")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/ı/g, "i")
    .replace(/\s+/g, " ")
    .trim();
}

export const WHEN_OPTIONS = Object.freeze([
  { value: "all", label: "Tüm tarihler" },
  { value: "upcoming", label: "Yaklaşan" },
  { value: "past", label: "Geçmiş" },
]);

export const EMPTY_EVENT_FILTER = Object.freeze({ status: "all", when: "all", query: "" });

/** An event is past once it has ended; upcoming otherwise (including one under way). */
function matchesWhen(event, when, now) {
  if (when === "all") return true;
  const ends = Date.parse(event.ends_at);
  if (Number.isNaN(ends)) return when === "upcoming";
  return when === "past" ? ends <= now : ends > now;
}

/** Events matching every part of `filter` ({ status, when, query }); words match name or id. */
export function filterEvents(events, filter = EMPTY_EVENT_FILTER, now = Date.now()) {
  const words = fold(filter.query).split(" ").filter(Boolean);
  return events.filter((event) => {
    if (filter.status && filter.status !== "all" && event.status !== filter.status) return false;
    if (!matchesWhen(event, filter.when ?? "all", now)) return false;
    const haystack = `${fold(event.name)} ${fold(event.id)}`;
    return words.every((word) => haystack.includes(word));
  });
}

/** How many parts of the filter narrow the list (for "N süzgeç etkin"). */
export function activeFilters(filter) {
  return (
    (filter.status && filter.status !== "all" ? 1 : 0) +
    (filter.when && filter.when !== "all" ? 1 : 0) +
    (fold(filter.query) ? 1 : 0)
  );
}

/**
 * Tickets matching a search: "#12" or "12" (the ticket number; a replacement
 * goes by its original's number, as its label says), part of the
 * ticket id or current outpoint (a txid), or part of the holder's key. Case
 * and surrounding spaces do not matter; an empty search matches all.
 */
export function searchTickets(tickets, query) {
  const q = fold(query).replace(/^#/, "");
  if (!q) return tickets;
  const number = /^\d{1,4}$/.test(q) ? Number(q) : null;
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const labelNumber = (t) => {
    if (!t.replaces) return ticketNumber(t);
    const original = byId.get(t.replaces);
    return original ? ticketNumber(original) : null;
  };
  return tickets.filter((t) => {
    if (number !== null && labelNumber(t) === number) return true;
    if (q.length < 4) return false; // short text would match almost every hex id
    return [t.id, t.outpoint, t.holder_pubkey].some((value) => typeof value === "string" && value.toLowerCase().includes(q));
  });
}
