/**
 * Past-event tickets and the "Katıldım" (attended) badge (WALLET-13).
 *
 * A ticket belongs to the past once its event has ended. Attendance comes from
 * the ticket itself: `status: "used"` or a `checked_in_at` time. In v1 the
 * wallet shows this from contract-shaped (mock) data; v2 (WALLET-05,
 * WALLET-14) connects it to the real ticket state and check-in records.
 */

export const ATTENDANCE = Object.freeze({
  attended: { label: "Katıldım", icon: "✓" },
  missed: { label: "Katılmadım", icon: "–" },
  void: { label: "Geçersiz", icon: "✕" },
});

/** Ended events only; a ticket whose event is unknown stays in the current list. */
export function isPastTicket(ticket, nowMs) {
  const end = Date.parse(ticket.event?.ends_at ?? "");
  return Number.isFinite(end) && end <= nowMs;
}

export function attendance(ticket) {
  if (ticket.status === "used" || ticket.checked_in_at) return "attended";
  if (ticket.status === "void") return "void";
  return "missed";
}

/** { current, past }: past tickets newest event first. */
export function splitTickets(tickets, nowMs) {
  const current = [];
  const past = [];
  for (const ticket of tickets) (isPastTicket(ticket, nowMs) ? past : current).push(ticket);
  past.sort(
    (a, b) => b.event.starts_at.localeCompare(a.event.starts_at) || a.id.localeCompare(b.id),
  );
  return { current, past };
}
