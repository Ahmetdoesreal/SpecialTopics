import { Button, SelectField, Table } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { shortKey } from "../assign/holderKey.js";
import { TxLink } from "../chain/TxLink.jsx";
import { formatMoney } from "../events/money.js";
import { failureNotice } from "../events/serverErrors.js";
import { RetryNotice } from "../layout/RetryNotice.jsx";
import { HISTORY_KINDS, KIND_TEXT, filterRows, historyCounts, historyCsv, historyRows } from "./txHistory.js";

const TIME = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});
export const HISTORY_PAGE = 25;

function price(value, currency) {
  if (value === null || value === undefined) return "—";
  const minor = Math.round(value);
  return Number.isSafeInteger(minor) && minor >= 0 ? `${formatMoney(minor)} ${currency ?? ""}`.trim() : "—";
}

const key = (pubkey) => (pubkey ? <code title={pubkey}>{shortKey(pubkey)}</code> : "Kulüp");

/**
 * PANEL-15: every assignment and transfer of the event's tickets, newest first,
 * from the API's transfer report. Loaded when opened (the report reads the whole
 * history store), refreshed on demand, filtered by kind, exported as CSV.
 */
export function TransactionHistory({ api, event, explorer }) {
  const [state, setState] = useState({ status: "closed", rows: [], error: null, at: null });
  const [kind, setKind] = useState("all");
  const [shown, setShown] = useState(HISTORY_PAGE);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setState((s) => ({ ...s, status: s.at ? "refreshing" : "loading", error: null }));
    try {
      const report = await api.getTransferReport(event.id);
      if (id === request.current) setState({ status: "ready", rows: historyRows(report), error: null, at: Date.now() });
    } catch (error) {
      if (id === request.current) setState((s) => ({ ...s, status: "error", error }));
    }
  }, [api, event.id]);

  useEffect(() => {
    // Another event: start closed again, and drop an answer still on its way.
    request.current += 1;
    setState({ status: "closed", rows: [], error: null, at: null });
    setKind("all");
    setShown(HISTORY_PAGE);
  }, [event.id]);

  if (state.status === "closed") {
    return (
      <section className="panel__txhistory" aria-label="İşlem geçmişi">
        <Button variant="secondary" onClick={load}>
          İşlem geçmişini göster
        </Button>
      </section>
    );
  }

  const busy = state.status === "loading" || state.status === "refreshing";
  const rows = filterRows(state.rows, kind);
  const counts = historyCounts(state.rows);
  const failure = state.status === "error" ? failureNotice(state.error, "İşlem geçmişi alınamadı.") : null;
  const href = `data:text/csv;charset=utf-8,${encodeURIComponent(historyCsv(rows))}`;

  return (
    <section className="panel__txhistory" aria-labelledby="txhistory-title" aria-busy={busy}>
      <h3 id="txhistory-title">İşlem geçmişi</h3>
      {failure && (
        <RetryNotice title={failure.title} onRetry={load} tone={failure.tone}>
          {failure.message}
        </RetryNotice>
      )}
      {state.status === "loading" && (
        <p className="panel__hint" role="status">
          İşlem geçmişi yükleniyor…
        </p>
      )}
      {state.at && (
        <>
          <p className="panel__hint">
            {counts.tickets} bilette {counts.assignments} atama, {counts.transfers} devir. Zincirdeki sıraya göre, en
            yenisi üstte.
          </p>
          <div className="panel__row">
            <SelectField
              id="txhistory-kind"
              label="Tür"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
                setShown(HISTORY_PAGE);
              }}
              options={Object.entries(HISTORY_KINDS).map(([value, label]) => ({ value, label }))}
            />
            <Button variant="secondary" onClick={load} disabled={busy}>
              {state.status === "refreshing" ? "Yenileniyor…" : "Yenile"}
            </Button>
          </div>
          {rows.length === 0 ? (
            <p className="panel__hint panel__empty">
              {state.rows.length === 0 ? "Bu etkinlikte henüz atama ya da devir yok." : "Bu türde işlem yok."}
            </p>
          ) : (
            <Table className="panel__table" aria-label={`${event.name} işlem geçmişi`}>
              <thead>
                <tr>
                  <th scope="col">Zaman</th>
                  <th scope="col">Bilet</th>
                  <th scope="col">Tür</th>
                  <th scope="col">Kimden</th>
                  <th scope="col">Kime</th>
                  <th scope="col">Fiyat</th>
                  <th scope="col">İşlem</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, shown).map((row) => (
                  <tr key={row.key} data-kind={row.kind}>
                    <td>
                      {row.at ? (
                        <time dateTime={row.at}>{TIME.format(new Date(row.at))}</time>
                      ) : (
                        "Onay bekliyor"
                      )}
                    </td>
                    <th scope="row" title={row.ticketId}>
                      #{row.number}
                    </th>
                    <td>{KIND_TEXT[row.kind] ?? row.kind}</td>
                    <td>{key(row.from)}</td>
                    <td>{key(row.to)}</td>
                    <td>{price(row.price, event.currency)}</td>
                    <td>
                      <TxLink txid={row.txid} {...(explorer !== undefined ? { base: explorer } : {})} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div className="panel__actions">
            {rows.length > shown && (
              <Button variant="secondary" onClick={() => setShown((n) => n + HISTORY_PAGE)}>
                Daha fazla göster ({rows.length - shown})
              </Button>
            )}
            {rows.length > 0 && (
              <a className="ct-button ct-button--secondary" href={href} download={`islem-gecmisi-${event.id}.csv`}>
                CSV olarak indir
              </a>
            )}
          </div>
        </>
      )}
    </section>
  );
}
