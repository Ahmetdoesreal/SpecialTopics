import { Button, Notice } from "@campus-tickets/ui";
import { useState } from "react";
import { txidOf } from "../chain/explorer.js";
import { MAX_ROWS, ROW_ERRORS, parseCsv, planAssignments } from "./bulkCsv.js";
import { shortKey, ticketNumber } from "./holderKey.js";
import { LabelledTable } from "../layout/LabelledTable.jsx";

const STOP_STATUSES = new Set([0, 401, 403]); // network or access: every next row would fail too

/**
 * Assign many tickets from a CSV (PANEL-11): paste or open a file, check the
 * plan, confirm payment, then assign row by row (POST /tickets/{id}/assign).
 * A row that fails is reported and skipped; a lost connection or a rejected
 * token stops the run, and the rows not yet sent stay listed for a retry.
 */
export function BulkAssign({ api, tickets, problemText, onAssigned, onFinished }) {
  const [text, setText] = useState("");
  const [paid, setPaid] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState({}); // line -> {ok, text, txid}
  const [stopped, setStopped] = useState(null);

  const rows = parseCsv(text);
  const plan = planAssignments(rows, tickets);
  const pending = plan.rows.filter((r) => !r.error && !outcome[r.line]?.ok);
  const canRun = !running && paid && pending.length > 0 && !plan.tooMany;

  async function readFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setText(await file.text());
    setOutcome({});
    setStopped(null);
  }

  async function run() {
    setRunning(true);
    setStopped(null);
    const done = [];
    try {
      for (const row of pending) {
        try {
          const assigned = await api.assignTicket(row.ticket.id, row.key);
          done.push(assigned);
          setOutcome((o) => ({ ...o, [row.line]: { ok: true, txid: txidOf(assigned.outpoint) } }));
          onAssigned?.(assigned);
        } catch (error) {
          setOutcome((o) => ({ ...o, [row.line]: { ok: false, text: problemText(error) } }));
          if (STOP_STATUSES.has(error?.status)) {
            setStopped(problemText(error));
            break;
          }
        }
      }
    } finally {
      setRunning(false);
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
              const state = row.error ? "invalid" : result ? (result.ok ? "done" : "failed") : "ready";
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
      <label className="panel__confirm">
        <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} disabled={running} />
        Listedeki her alıcının ödemesini sistem dışında aldım ve kontrol ettim.
      </label>
      <Button onClick={run} disabled={!canRun}>
        {running ? "Atanıyor…" : `${pending.length} bileti ata`}
      </Button>
    </div>
  );
}
