/**
 * The state a holder sees on a ticket (WALLET-05).
 *
 * The API's `status` (unassigned/assigned/used/void, contracts/openapi.yaml) says
 * what the ticket can still do; the wallet adds the event's time:
 *
 *   unused    assigned, event not over: can be shown at the gate or passed on
 *   used      checked in, event not over
 *   souvenir  the event is over: kept as a keepsake (with "Katıldım" if used)
 *   void      replaced or cancelled by the organizer, at any time
 */
import { isPastTicket } from "./pastTickets.js";

export const TICKET_STATES = Object.freeze({
  unused: { label: "Kullanılmamış" },
  used: { label: "Kullanıldı" },
  souvenir: { label: "Hatıra" },
  void: { label: "Geçersiz" },
  unassigned: { label: "Atanmamış" },
});

export function ticketState(ticket, nowMs) {
  if (ticket.status === "void") return "void";
  if (ticket.status === "unassigned") return "unassigned";
  if (isPastTicket(ticket, nowMs)) return "souvenir";
  if (ticket.status === "used" || ticket.checked_in_at) return "used";
  return "unused";
}

export const HISTORY_KINDS = Object.freeze({
  mint: "Basıldı",
  assignment: "Size atandı",
  transfer: "Devredildi",
});

/**
 * GET /tickets/{id} `history` -> rows for the history list, oldest first.
 * `mine` marks the outputs held by `publicKey`; the last row is the current one.
 */
export function historyRows(history, publicKey) {
  const rows = (Array.isArray(history) ? history : []).map((entry, index, all) => ({
    key: entry.outpoint,
    kind: entry.kind,
    label:
      entry.kind === "assignment" && entry.holder_pubkey !== publicKey
        ? "Atandı"
        : (HISTORY_KINDS[entry.kind] ?? entry.kind ?? "Bilinmeyen işlem"),
    txid: entry.txid,
    at: entry.at ?? null,
    price: typeof entry.price === "number" ? entry.price : null,
    holder: entry.holder_pubkey ?? null,
    mine: Boolean(publicKey) && entry.holder_pubkey === publicKey,
    current: index === all.length - 1 && !entry.spent,
  }));
  return rows;
}
