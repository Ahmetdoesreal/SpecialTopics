// Lost ticket (PANEL-14): find the holder's ticket, check it can be reissued, and
// explain the API's answers. The flow itself is in LostTicket.jsx.
import { ApiError } from "../api/mockApi.js";
import { accessProblemText } from "../events/serverErrors.js";
import { parseHolderKey, ticketNumber } from "../assign/holderKey.js";

/** Why a ticket cannot be reissued, or null when it can (assigned, not used). */
export function reissueBlock(ticket) {
  if (!ticket) return "Bu numarada ya da anahtarda bir bilet yok.";
  if (ticket.status === "void") {
    return ticket.replaced_by
      ? "Bu bilet zaten geçersiz; yerine yedek bilet basılmış."
      : "Bu bilet zaten geçersiz.";
  }
  if (ticket.status === "used" || ticket.checked_in_at) {
    return "Bu bilet kapıda kullanılmış; yeniden düzenlenemez.";
  }
  if (ticket.status === "unassigned") return "Bu bilet henüz kimseye atanmamış; doğrudan atayın.";
  return null;
}

/**
 * The tickets a search matches: "#12" / "12" by ticket number among the event's
 * mint outputs, or a holder key (the old one, e.g. from the assignment history).
 */
export function findTickets(tickets, query) {
  const text = String(query ?? "").trim();
  if (!text) return [];
  const number = /^#?(\d{1,4})$/.exec(text);
  if (number) {
    const n = Number(number[1]);
    return tickets.filter((t) => !t.replaces && ticketNumber(t) === n);
  }
  const key = parseHolderKey(text);
  if (key.ok) return tickets.filter((t) => t.holder_pubkey === key.key);
  return [];
}

/** Ticket label for people: "#12", or "#12'nin yedeği" for a replacement. */
export function ticketLabel(ticket, tickets) {
  if (ticket.replaces) {
    const original = tickets.find((t) => t.id === ticket.replaces);
    return original ? `#${ticketNumber(original)} yedeği` : "Yedek bilet";
  }
  return `#${ticketNumber(ticket)}`;
}

const CONFLICT = {
  ticket_used: "Bilet bu arada kapıda kullanılmış; yeniden düzenlenemez.",
  ticket_void: "Bilet bu arada geçersiz kılınmış; listeyi yenileyin.",
  ticket_not_assigned: "Bilet atanmamış görünüyor; listeyi yenileyin.",
  output_spent:
    "Bilet zincirde başka bir işlemle taşınmış (devir ya da hatıra). Listeyi yenileyip bileti yeniden arayın.",
};

/** What went wrong with POST /tickets/{id}/reissue, in the organizer's words. */
export function reissueError(error) {
  const title = "Bilet yeniden düzenlenemedi.";
  if (error instanceof ApiError) {
    const access = accessProblemText(error);
    if (access) return { tone: "danger", title, message: access };
    if (error.status === 409) {
      return { tone: "warning", title, message: CONFLICT[error.problem?.code] ?? error.problem?.detail ?? error.message };
    }
    if (error.status === 404) return { tone: "warning", title, message: "Bilet bulunamadı; listeyi yenileyin." };
    if (error.status === 502) {
      return { tone: "danger", title, message: "Zincir işlemi yapılamadı; eski bilet geçerli kaldı. Biraz sonra tekrar deneyin." };
    }
  }
  return { tone: "danger", title, message: "Sunucuya ulaşılamadı; eski bilet geçerli kaldı. Tekrar deneyin." };
}
