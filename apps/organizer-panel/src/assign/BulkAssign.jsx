import { Button, Notice } from "@campus-tickets/ui";
import { useEffect, useRef, useState } from "react";
import { txidOf } from "../chain/explorer.js";
import { MAX_ROWS, ROW_ERRORS, parseCsv, planAssignments } from "./bulkCsv.js";
import { shortKey, ticketNumber } from "./holderKey.js";
import { LabelledTable } from "../layout/LabelledTable.jsx";
import { outcomeUnknown } from "../api/retry.js";
import { ConfirmBox } from "../layout/ConfirmBox.jsx";
import { DUPLICATE_TEXT, duplicateWarnings, ticketsHeldBy } from "./duplicates.js";

export const BULK_FORM_ERRORS = Object.freeze({
  paid: "Atamadan önce listedeki ödemelerin hepsini aldığınızı onaylayın.",
  duplicates: "Uyarılı satırları da atamak istiyorsanız kutuyu işaretleyin; değilse dosyayı düzeltin.",
});

/**
 * Which keys already hold a ticket of the event: key -> tickets (PANEL-12).
 * Loaded once there are keys to check and again after each run.
 */
function useHolders(api, eventId, active, version) {
  const [state, setState] = useState({ holders: new Map(), failed: false });
  useEffect(() => {
    if (!active || !eventId) return undefined;
    let live = true;
    api.listTickets({ event_id: eventId }).then(
      (tickets) => {
        const holders = new Map();
        for (const t of tickets) {
          if (t.holder_pubkey && !holders.has(t.holder_pubkey)) {
            holders.set(t.holder_pubkey, ticketsHeldBy(tickets, t.holder_pubkey));
          }
        }
        if (live) setState({ holders, failed: false });
      },
      () => live && setState((s) => ({ ...s, failed: true })),
    );
    return () => {
      live = false;
    };
  }, [api, eventId, active, version]);
  return state;
}

const STOP_STATUSES = new Set([0, 401, 403]); // network or access: every next row would fail too

/** Whether every next row would fail the same way, so the run should stop (PANEL-06). */
function stopsTheRun(error) {
  if (STOP_STATUSES.has(error?.status)) return true;
  return error?.problem?.code === "store_unavailable";
}

/**
 * Assign many tickets from a CSV (PANEL-11): paste or open a file, check the
 * plan, confirm payment, then assign row by row (POST /tickets/{id}/assign).
 * A row that fails is reported and skipped; a lost connection or a rejected
 * token stops the run, and the rows not yet sent stay listed for a retry.
 */
export function BulkAssign({ api, eventId, tickets, problemText, onAssigned, onFinished }) {
  const [text, setText] = useState("");
  const [paid, setPaid] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState({}); // line -> {ok, text, txid}
  const [stopped, setStopped] = useState(null);
  const [attempted, setAttempted] = useState(false);
  const [allowDuplicates, setAllowDuplicates] = useState(false);
  const [runs, setRuns] = useState(0);
  const inFlight = useRef(false);

  const rows = parseCsv(text);
  // PANEL-06: a sent row keeps the ticket it was sent with. A done row is out of the
  // plan; a row whose outcome is unknown must be retried with the very same request,
  // so its ticket is not offered to another row.
  const kept = (row) => outcome[row.line]?.ok || outcome[row.line]?.unknown;
  const held = new Set(rows.filter(kept).map((row) => outcome[row.line].ticket.id));
  const open = planAssignments(
    rows.filter((row) => !kept(row)),
    tickets.filter((ticket) => !held.has(ticket.id)),
  );
  const byLine = new Map(open.rows.map((row) => [row.line, row]));
  const planned = rows.map((row) =>
    kept(row) ? { ...row, error: null, ticket: outcome[row.line].ticket } : byLine.get(row.line),
  );
  const plan = { rows: planned, ready: planned.filter((r) => !r.error).length, tooMany: rows.length > MAX_ROWS };
  const pending = planned.filter((r) => !r.error && !outcome[r.line]?.ok);
  const canRun = !running && pending.length > 0 && !plan.tooMany;
  // PANEL-12: one buyer on several rows, or a buyer who already has a ticket.
  const { holders, failed: holdersFailed } = useHolders(api, eventId ?? tickets[0]?.event_id, rows.some((r) => r.key), runs);
  const warnings = duplicateWarnings(
    planned.filter((r) => !outcome[r.line]?.ok),
    holders,
  );
  const warned = pending.filter((r) => warnings[r.line]);
  const paidError = attempted && !paid ? BULK_FORM_ERRORS.paid : undefined;
  const duplicatesError = attempted && warned.length > 0 && !allowDuplicates ? BULK_FORM_ERRORS.duplicates : undefined;

  async function readFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setText(await file.text());
    setOutcome({});
    setStopped(null);
    setAllowDuplicates(false);
  }

  async function run() {
    setAttempted(true);
    if (!canRun || !paid || (warned.length > 0 && !allowDuplicates) || inFlight.current) return;
    inFlight.current = true;
    setRunning(true);
    setStopped(null);
    const done = [];
    try {
      for (const row of pending) {
        try {
          const assigned = await api.assignTicket(row.ticket.id, row.key);
          done.push(assigned);
          setOutcome((o) => ({ ...o, [row.line]: { ok: true, txid: txidOf(assigned.outpoint), ticket: row.ticket } }));
          onAssigned?.(assigned);
        } catch (error) {
          const unknown = outcomeUnknown(error);
          const text = unknown ? "Sonuç bilinmiyor; yeniden deneyin (bilet iki kez atanmaz)." : problemText(error);
          setOutcome((o) => ({
            ...o,
            [row.line]: { ok: false, unknown, text, ticket: row.ticket },
          }));
          if (stopsTheRun(error)) {
            setStopped(problemText(error));
            break;
          }
        }
      }
    } finally {
      inFlight.current = false;
      setRunning(false);
      setRuns((n) => n + 1);
      onFinished?.(done);
    }
  }

  const okCount = Object.values(outcome).filter((o) => o.ok).length;
  const failCount = Object.values(outcome).filter((o) => !o.ok).length;

  return (
    <div className="panel__bulk">
      <p className="panel__hint">
        Her satıra bir alıcı anahtarı, isterseniz virgülden sonra bilet numarası yazın. Numarasız satırlara boş
        biletler sırayla verilir. Dosyaya ad, e-posta ya da telefon yazmayın.
      </p>
      <label className="ct-field__label" htmlFor="bulk-csv">
        CSV (holder_pubkey,ticket)
      </label>
      <textarea
        id="bulk-csv"
        className="ct-field__control panel__csv"
        rows={6}
        value={text}
        spellCheck={false}
        disabled={running}
        onChange={(e) => {
          setText(e.target.value);
          setOutcome({});
          setStopped(null);
          setAllowDuplicates(false);
        }}
      />
      <label className="panel__file">
        CSV dosyası aç
        <input type="file" accept=".csv,text/csv,text/plain" onChange={readFile} disabled={running} />
      </label>

      {plan.tooMany && (
        <Notice tone="warning" title="Dosya çok uzun.">
          Bir seferde en çok {MAX_ROWS} satır atanabilir; dosyayı bölün.
        </Notice>
      )}
      {rows.length > 0 && (
        <LabelledTable aria-label="Toplu atama planı">
          <thead>
            <tr>
              <th scope="col">Satır</th>
              <th scope="col">Anahtar</th>
              <th scope="col">Bilet</th>
              <th scope="col">Durum</th>
            </tr>
          </thead>
          <tbody>
            {plan.rows.map((row) => {
              const result = outcome[row.line];
              const failedState = result?.unknown ? "unknown" : "failed";
              const warning = warnings[row.line];
              const readyState = warning ? "warning" : "ready";
              const state = result ? (result.ok ? "done" : failedState) : row.error ? "invalid" : readyState;
              return (
                <tr key={row.line} data-state={state}>
                  <td>{row.line}</td>
                  <td>{row.key ? <code title={row.key}>{shortKey(row.key)}</code> : "—"}</td>
                  <td>{row.ticket ? `#${ticketNumber(row.ticket)}` : row.ticketNo ? `#${row.ticketNo}` : "—"}</td>
                  <td>
                    {row.error
                      ? ROW_ERRORS[row.error]
                      : result
                        ? result.ok
                          ? "Atandı"
                          : result.text
                        : warning
                          ? `Hazır. Uyarı: ${warning.map((code) => DUPLICATE_TEXT[code]).join(" ")}`
                          : "Hazır"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </LabelledTable>
      )}
      {rows.length > 0 && (
        <p className="panel__hint" role="status">
          {plan.ready} satır atanabilir, {plan.rows.length - plan.ready} satırda sorun var
          {okCount + failCount > 0 && ` · ${okCount} atandı, ${failCount} başarısız`}.
        </p>
      )}
      {stopped && (
        <Notice tone="danger" title="Toplu atama durdu.">
          {stopped} Gönderilmeyen satırlar listede kaldı; sorunu giderip yeniden başlatın.
        </Notice>
      )}
      {holdersFailed && rows.some((r) => r.key) && (
        <p className="panel__hint">
          Anahtarların bu etkinlikte bileti olup olmadığı kontrol edilemedi; yalnızca dosyadaki tekrarlar gösteriliyor.
        </p>
      )}
      {warned.length > 0 && (
        <Notice tone="warning" title={`${warned.length} satırda aynı alıcıya birden çok bilet gidiyor.`}>
          Aynı anahtar dosyada iki kez yazılmış ya da alıcının zaten bileti olabilir. Satırları kontrol edin.
          <ConfirmBox
            name="bulk-duplicates"
            checked={allowDuplicates}
            onChange={setAllowDuplicates}
            error={duplicatesError}
            disabled={running}
          >
            Uyarılı {warned.length} satırı da atamak istiyorum.
          </ConfirmBox>
        </Notice>
      )}
      <ConfirmBox name="bulk-paid" checked={paid} onChange={setPaid} error={paidError} disabled={running}>
        Listedeki her alıcının ödemesini sistem dışında aldım ve kontrol ettim.
      </ConfirmBox>
      <Button onClick={run} disabled={!canRun}>
        {running
          ? "Atanıyor…"
          : failCount > 0 || stopped
            ? `Kalan ${pending.length} satırı yeniden dene`
            : `${pending.length} bileti ata`}
      </Button>
    </div>
  );
}
