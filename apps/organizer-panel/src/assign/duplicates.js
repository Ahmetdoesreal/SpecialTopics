// Double-assignment guards (PANEL-12). Pure functions.
//
// The API already refuses to assign a ticket twice (409 ticket_not_unassigned).
// What it cannot know is that the organizer is about to give a *second* ticket
// to the same buyer by mistake: the same key scanned twice, or the same row
// pasted twice in a CSV. That is allowed (one buyer may pay for two seats) but
// only after the organizer says so.
import { ticketNumber } from "./holderKey.js";

/** Tickets of one event the key already holds or held (assigned or used), by number. */
export function ticketsHeldBy(tickets, key) {
  if (!key) return [];
  return tickets
    .filter((t) => t.holder_pubkey === key && (t.status === "assigned" || t.status === "used"))
    .sort((a, b) => ticketNumber(a) - ticketNumber(b));
}

/** "#3" or "#3, #7 ve #9" for a list of tickets. */
export function numbersText(tickets) {
  const numbers = tickets.map((t) => `#${ticketNumber(t)}`);
  if (numbers.length <= 1) return numbers.join("");
  return `${numbers.slice(0, -1).join(", ")} ve ${numbers.at(-1)}`;
}

export const DUPLICATE_TEXT = Object.freeze({
  key_twice: "Bu anahtar dosyada birden çok satırda geçiyor.",
  key_has_ticket: "Bu anahtarın bu etkinlikte zaten bileti var.",
});

/**
 * Warnings for planned CSV rows: { line -> [codes] } for keys that appear on
 * more than one valid row, or that already hold a ticket of the event
 * (`holders`: key -> tickets). Rows with errors are not counted.
 */
export function duplicateWarnings(rows, holders = new Map()) {
  const lines = new Map();
  for (const row of rows) {
    if (row.error || !row.key) continue;
    lines.set(row.key, [...(lines.get(row.key) ?? []), row.line]);
  }
  const warnings = {};
  for (const row of rows) {
    if (row.error || !row.key) continue;
    const codes = [];
    if (lines.get(row.key).length > 1) codes.push("key_twice");
    if ((holders.get(row.key) ?? []).length > 0) codes.push("key_has_ticket");
    if (codes.length) warnings[row.line] = codes;
  }
  return warnings;
}
