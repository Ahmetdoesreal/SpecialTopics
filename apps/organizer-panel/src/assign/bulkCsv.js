// Bulk assignment from CSV (PANEL-11).
//
// One row per ticket to hand out: the buyer's wallet key and, optionally, which
// ticket (number as the panel shows it, #1 = vout 0). Rows without a ticket get
// the lowest-numbered free tickets in order. A header row is allowed; commas or
// semicolons (Excel in Turkish locale) both work. Only keys: names, e-mails or
// phone numbers never go into the file, the plan, or the log.
//
//   holder_pubkey,ticket
//   02ab…,12
//   03cd…
import { parseHolderKey, ticketNumber } from "./holderKey.js";

export const MAX_ROWS = 300;

export const ROW_ERRORS = Object.freeze({
  bad_key: "Anahtar geçersiz (02/03 ile başlayan 66 karakter olmalı).",
  uncompressed_key: "Sıkıştırılmamış anahtar (04…); cüzdandaki bilet anahtarını kullanın.",
  bad_ticket: "Bilet numarası pozitif bir tam sayı olmalı.",
  ticket_taken: "Bu bilet atanmayı beklemiyor (atanmış, kullanılmış ya da yok).",
  ticket_twice: "Bu bilet dosyada birden çok kez geçiyor.",
  no_ticket_left: "Bu satıra verilecek boş bilet kalmadı.",
  extra_columns: "Satırda fazladan sütun var; yalnızca anahtar ve bilet numarası yazın.",
});

// The history export (assignLog.logCsv) can be read back: its extra columns are
// the panel's own (ticket id, txid, mode, time), never personal data.
export const LOG_HEADER = "holder_pubkey,ticket,ticket_id,txid,mode,at";
const HEADER_WORDS = /^(holder_?pubkey|pubkey|anahtar|key)$/i;

function splitLine(line) {
  const separator = line.includes(";") && !line.includes(",") ? ";" : ",";
  return line.split(separator).map((cell) => cell.trim().replace(/^"(.*)"$/, "$1").trim());
}

/** CSV text -> [{line, key, error, ticketNo}] (empty and # lines skipped). */
export function parseCsv(text) {
  const rows = [];
  let header = null;
  const lines = String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((raw, index) => {
    if (!raw.trim() || raw.trim().startsWith("#")) return;
    const cells = splitLine(raw);
    if (rows.length === 0 && !header && HEADER_WORDS.test(cells[0])) {
      header = cells.join(",");
      return;
    }
    const row = { line: index + 1, key: null, error: null, ticketNo: null };
    const parsed = parseHolderKey(cells[0]);
    const extra = header !== LOG_HEADER && cells.length > 2 && cells.slice(2).some(Boolean);
    if (extra) row.error = "extra_columns";
    else if (!parsed.ok) row.error = parsed.error === "uncompressed" ? "uncompressed_key" : "bad_key";
    else row.key = parsed.key;
    if (cells[1]) {
      const number = /^#?\d+$/.test(cells[1]) ? Number(cells[1].replace("#", "")) : NaN;
      if (Number.isSafeInteger(number) && number >= 1) row.ticketNo = number;
      else row.error ??= "bad_ticket";
    }
    rows.push(row);
  });
  return rows;
}

/**
 * Match rows to the event's unassigned tickets. Returns
 * { rows: [{...row, ticket, error}], ready, tooMany } where `ready` counts rows
 * that can be assigned. Explicit ticket numbers are taken first, then the rest
 * get the free tickets in number order.
 */
export function planAssignments(rows, unassigned) {
  const tooMany = rows.length > MAX_ROWS;
  const free = new Map([...unassigned].sort((a, b) => ticketNumber(a) - ticketNumber(b)).map((t) => [ticketNumber(t), t]));
  const wanted = new Map();
  for (const row of rows) if (row.ticketNo) wanted.set(row.ticketNo, (wanted.get(row.ticketNo) ?? 0) + 1);
  const planned = rows.map((row) => {
    if (row.error) return { ...row, ticket: null };
    if (row.ticketNo === null) return { ...row, ticket: null, auto: true };
    if (wanted.get(row.ticketNo) > 1) return { ...row, ticket: null, error: "ticket_twice" };
    const ticket = free.get(row.ticketNo);
    if (!ticket) return { ...row, ticket: null, error: "ticket_taken" };
    free.delete(row.ticketNo);
    return { ...row, ticket };
  });
  const remaining = [...free.values()];
  for (const row of planned) {
    if (!row.auto) continue;
    const ticket = remaining.shift();
    row.ticket = ticket ?? null;
    if (!ticket) row.error = "no_ticket_left";
    delete row.auto;
  }
  return { rows: planned, ready: planned.filter((r) => !r.error).length, tooMany };
}
