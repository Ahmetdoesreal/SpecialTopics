// The event's chain transactions (PANEL-15), from GET /reports/events/{id}/transfers
// (DATA-10): every assignment and transfer of every ticket in one list, newest
// first, with the ticket's number, both keys, the price and the transaction.

export const HISTORY_KINDS = Object.freeze({
  all: "Tümü",
  assignment: "Atamalar",
  transfer: "Devirler",
});

export const KIND_TEXT = Object.freeze({ assignment: "Atama", transfer: "Devir" });

const vout = (outpoint) => Number(outpoint.split(":")[1]);

/**
 * Rows of the report, newest first: by time, then by block height (a move
 * without a time yet, still unconfirmed, comes first), then ticket and kind.
 * `number` is the ticket's position in the mint (vout + 1).
 */
export function historyRows(report) {
  const rows = [];
  for (const ticket of report?.tickets ?? []) {
    ticket.moves.forEach((move, index) => {
      rows.push({
        key: `${move.txid}:${ticket.ticket_id}:${index}`,
        ticketId: ticket.ticket_id,
        number: vout(ticket.ticket_id) + 1,
        step: index,
        kind: move.kind,
        txid: move.txid,
        at: move.at,
        blockHeight: move.block_height,
        from: move.from_pubkey,
        to: move.to_pubkey,
        price: move.price,
      });
    });
  }
  const time = (row) => (row.at ? Date.parse(row.at) : Number.POSITIVE_INFINITY);
  const height = (row) => row.blockHeight ?? Number.POSITIVE_INFINITY;
  return rows.sort(
    (a, b) => time(b) - time(a) || height(b) - height(a) || a.number - b.number || b.step - a.step,
  );
}

export function filterRows(rows, kind) {
  return kind === "all" ? rows : rows.filter((row) => row.kind === kind);
}

/** { assignments, transfers, tickets }: counts for the line above the table. */
export function historyCounts(rows) {
  return {
    assignments: rows.filter((r) => r.kind === "assignment").length,
    transfers: rows.filter((r) => r.kind === "transfer").length,
    tickets: new Set(rows.map((r) => r.ticketId)).size,
  };
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? "" : String(value);
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The rows as CSV (RFC 4180), oldest first, for a spreadsheet. */
export function historyCsv(rows) {
  const header = ["at", "block_height", "ticket", "ticket_id", "kind", "from_pubkey", "to_pubkey", "price", "txid"];
  const lines = [...rows].reverse().map((r) =>
    [r.at, r.blockHeight, r.number, r.ticketId, r.kind, r.from, r.to, r.price, r.txid].map(csvCell).join(","),
  );
  return `${[header.join(","), ...lines].join("\r\n")}\r\n`;
}
