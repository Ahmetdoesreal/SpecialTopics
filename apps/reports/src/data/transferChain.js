/**
 * A ticket's transfer chain and the event's transfers as CSV (MODEL-10), from a
 * TransferReport (GET /reports/events/{id}/transfers, contracts/openapi.yaml).
 * Pure functions: they never mutate the report.
 */

export const KIND_LABELS = Object.freeze({ assignment: "Atama", transfer: "Devir" });

/**
 * The holders a ticket passed through, in chain order.
 *
 * `stops[0]` is the organizer (no key: minted, not yet assigned); each move adds
 * the stop it leads to. A move whose `from_pubkey` is not the previous holder is
 * marked `gap` (the store missed a move), and a move to the same key is `self`
 * (a resale that came back, or a re-key with the same holder). `consistent` is
 * false when there is a gap or the last stop is not the ticket's current holder.
 */
export function chainOf(ticket) {
  const stops = [{ pubkey: null, step: 0 }];
  const links = ticket.moves.map((move, index) => {
    const before = stops.at(-1).pubkey;
    const step = index + 1;
    stops.push({ pubkey: move.to_pubkey, step });
    return {
      step,
      kind: move.kind,
      from: step - 1,
      to: step,
      price: move.price,
      at: move.at,
      blockHeight: move.block_height,
      txid: move.txid,
      outpoint: move.outpoint,
      gap: move.from_pubkey !== before,
      self: move.from_pubkey !== null && move.from_pubkey === move.to_pubkey,
    };
  });
  const last = stops.at(-1).pubkey;
  return {
    ticketId: ticket.ticket_id,
    holder: ticket.holder_pubkey,
    transferCount: ticket.transfer_count,
    stops,
    links,
    consistent: links.every((link) => !link.gap) && last === (ticket.holder_pubkey ?? null),
  };
}

/** Short labels for keys: "Sahip 1", "Sahip 2"… per distinct holder, in order of first appearance. */
export function holderNames(chain) {
  const names = new Map();
  for (const stop of chain.stops) {
    if (stop.pubkey !== null && !names.has(stop.pubkey)) names.set(stop.pubkey, `Sahip ${names.size + 1}`);
  }
  return (pubkey) => (pubkey === null ? "Düzenleyici" : names.get(pubkey) ?? "?");
}

/** Tickets that moved at least once (assignment counts), longest chains first, then by id. */
export function movedTickets(report) {
  return report.tickets
    .filter((t) => t.moves.length > 0)
    .sort((a, b) => b.moves.length - a.moves.length || a.ticket_id.localeCompare(b.ticket_id));
}

// --- CSV ---------------------------------------------------------------------------------

export const CSV_COLUMNS = Object.freeze([
  "event_id",
  "ticket_id",
  "step",
  "kind",
  "from_pubkey",
  "to_pubkey",
  "price",
  "at",
  "block_height",
  "txid",
  "outpoint",
  "current_holder",
]);

const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV field (RFC 4180). Numbers are written as they are; text that a
 * spreadsheet would run as a formula gets a leading apostrophe (OWASP CSV
 * injection), and text with a comma, quote or line break is quoted.
 */
export function csvField(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let text = String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Every move of every ticket, one row each, in chain order; a ticket that never
 * moved gets one row with step 0 so the file counts every minted ticket. CRLF line
 * ends and a UTF-8 byte-order mark so spreadsheet programs open it as UTF-8.
 */
export function transfersCsv(report) {
  const lines = [CSV_COLUMNS.join(",")];
  for (const ticket of report.tickets) {
    const base = { event_id: report.event_id, ticket_id: ticket.ticket_id, current_holder: ticket.holder_pubkey };
    if (ticket.moves.length === 0) {
      lines.push(CSV_COLUMNS.map((column) => csvField(column === "step" ? 0 : base[column])).join(","));
      continue;
    }
    ticket.moves.forEach((move, index) => {
      const row = {
        ...base,
        step: index + 1,
        kind: move.kind,
        from_pubkey: move.from_pubkey,
        to_pubkey: move.to_pubkey,
        price: move.price,
        at: move.at,
        block_height: move.block_height,
        txid: move.txid,
        outpoint: move.outpoint,
      };
      lines.push(CSV_COLUMNS.map((column) => csvField(row[column])).join(","));
    });
  }
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/** `transfers-<event>-<YYYYMMDD>.csv`, dated by the report's generated_at (UTC). */
export function csvFileName(report) {
  const day = (report.generated_at ?? "").slice(0, 10).replace(/-/g, "");
  return `transfers-${report.event_id}${/^\d{8}$/.test(day) ? `-${day}` : ""}.csv`;
}

/** Save text as a file through a temporary link (no server round trip). */
export function downloadText(name, text, type = "text/csv;charset=utf-8", doc = globalThis.document) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  try {
    const link = doc.createElement("a");
    link.href = url;
    link.download = name;
    doc.body.append(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
