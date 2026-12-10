import { useEffect, useState } from "react";
import { Button, Card, Notice } from "@campus-tickets/ui";
import { ApiError, NetworkError, REPORT_TIME_ZONE } from "./api/reportsApi.js";
import { ChartCard } from "./ChartCard.jsx";
import { ColumnChart } from "./charts/ColumnChart.jsx";
import { DataTable } from "./charts/DataTable.jsx";
import { TransferChainChart, TransferChainTable } from "./charts/TransferChain.jsx";
import { formatCount, formatDate, formatHour, formatPercent, formatPrice } from "./data/report.js";
import { chainOf, csvFileName, downloadText, transfersCsv } from "./data/transferChain.js";

const shortKey = (key) => (key ? `${key.slice(0, 8)}…${key.slice(-4)}` : "—");
const shortTicket = (id) => {
  const [txid, vout] = id.split(":");
  return `${txid.slice(0, 8)}…:${vout}`;
};

/** Gates seen in any hour, sorted, for the per-gate table columns. */
export function gatesOf(hours) {
  return [...new Set(hours.flatMap((h) => Object.keys(h.by_gate ?? {})))].sort();
}

/** Last recorded price of a ticket's transfers, or null. */
export function lastPrice(ticket) {
  const priced = ticket.moves.filter((m) => m.kind === "transfer" && m.price !== null);
  return priced.length ? priced.at(-1).price : null;
}

export function errorText(error) {
  if (error instanceof NetworkError) return "Sunucuya ulaşılamadı.";
  if (error instanceof ApiError && error.status === 404) return "Etkinlik bulunamadı.";
  return "Sunucu isteği yanıtlayamadı.";
}

/**
 * One event: counts, gate entries per hour (event's local time, per gate) and
 * every ticket's transfers, from GET /reports/events/{id} and .../transfers.
 */
export function EventDetail({ api, eventId, onBack, onUnauthorized, download = downloadText }) {
  const [state, setState] = useState({ status: "loading" });
  const [selected, setSelected] = useState(null);

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    Promise.all([api.getEventReport(eventId, { tz: REPORT_TIME_ZONE }), api.getTransferReport(eventId)])
      .then(([report, transfers]) => live && setState({ status: "ready", report, transfers }))
      .catch((error) => {
        if (!live) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) onUnauthorized?.(error);
        setState({ status: "error", error });
      });
    return () => {
      live = false;
    };
  }, [api, eventId, onUnauthorized]);

  const back = (
    <Button variant="secondary" onClick={onBack}>
      Tüm etkinlikler
    </Button>
  );
  if (state.status === "loading") {
    return (
      <section className="reports__detail" aria-busy="true">
        {back}
        <p className="reports__hint" role="status">
          Etkinlik raporu yükleniyor…
        </p>
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section className="reports__detail">
        {back}
        <Notice tone="danger" title="Etkinlik raporu alınamadı.">
          {errorText(state.error)}
        </Notice>
      </section>
    );
  }

  const { report, transfers } = state;
  const hours = report.checkins_by_hour;
  const gates = gatesOf(hours);
  const moved = transfers.tickets.filter((t) => t.moves.length > 0);
  // The chain shown: the ticket picked in the table, else the first one that moved.
  const shown = moved.find((t) => t.ticket_id === selected) ?? moved[0] ?? null;
  const chain = shown ? chainOf(shown) : null;
  return (
    <section className="reports__detail" aria-labelledby="event-report-title">
      {back}
      <h2 id="event-report-title">{report.name}</h2>
      <p className="reports__hint">{formatDate(report.starts_at)}</p>
      <dl className="reports__tiles">
        {[
          ["minted", "Üretilen", formatCount(report.minted)],
          ["transferred", "Transfer edilen", formatCount(report.transferred)],
          ["used", "Kullanılan", formatCount(report.used)],
          ["attendance", "Katılım", report.minted ? formatPercent(report.used / report.minted) : "—"],
        ].map(([key, label, value]) => (
          <div key={key} className="reports__tile" data-tile={key}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      {hours.length > 0 ? (
        <ChartCard
          title="Saatlik giriş"
          subtitle={`Saatler ${REPORT_TIME_ZONE} saatiyle`}
          chart={
            <ColumnChart
              title={`${report.name} için saatlik giriş sayısı`}
              valueLabel="giriş"
              points={hours.map((row) => ({ key: row.hour, label: formatHour(row.hour), value: row.count }))}
            />
          }
          table={
            <DataTable
              caption={`${report.name} · kapı başına saatlik giriş`}
              columns={[
                { key: "hour", label: "Saat" },
                ...gates.map((gate) => ({ key: `gate:${gate}`, label: gate, numeric: true })),
                { key: "count", label: "Toplam", numeric: true },
              ]}
              rows={hours.map((row) => ({
                key: row.hour,
                hour: formatHour(row.hour),
                ...Object.fromEntries(gates.map((g) => [`gate:${g}`, formatCount(row.by_gate[g] ?? 0)])),
                count: formatCount(row.count),
              }))}
            />
          }
        />
      ) : (
        <p className="reports__hint">Bu etkinlikte henüz kapı girişi yok.</p>
      )}

      <Card title="Bilet hareketleri" className="reports__card">
        <div className="reports__card-bar">
          <p className="reports__hint">
            {formatCount(transfers.transferred)} bilet toplam {formatCount(transfers.transfers)} kez devredildi.
          </p>
          <div className="reports__controls">
            <Button
              variant="secondary"
              onClick={() => download(csvFileName(transfers), transfersCsv(transfers))}
              disabled={transfers.tickets.length === 0}
            >
              CSV olarak indir
            </Button>
          </div>
        </div>
        {moved.length > 0 ? (
          <DataTable
            caption={`${report.name} · bilet başına devir`}
            columns={[
              { key: "ticket", label: "Bilet" },
              { key: "holder", label: "Şimdiki sahip" },
              { key: "count", label: "Devir", numeric: true },
              { key: "price", label: "Son fiyat", numeric: true },
            ]}
            rows={moved.map((t) => {
              const price = lastPrice(t);
              return {
                key: t.ticket_id,
                ticket: (
                  <Button
                    variant="link"
                    className="reports__row-action"
                    aria-pressed={t === shown}
                    aria-label={`${shortTicket(t.ticket_id)} zincirini göster`}
                    onClick={() => setSelected(t.ticket_id)}
                  >
                    <code title={t.ticket_id}>{shortTicket(t.ticket_id)}</code>
                  </Button>
                ),
                holder: <code title={t.holder_pubkey ?? ""}>{shortKey(t.holder_pubkey)}</code>,
                count: formatCount(t.transfer_count),
                price: price === null ? "—" : formatPrice(price),
              };
            })}
          />
        ) : (
          <p className="reports__hint">Henüz atanmış bilet yok.</p>
        )}
      </Card>

      {chain && (
        <ChartCard
          key={chain.ticketId}
          title="Devir zinciri"
          subtitle={`Bilet ${shortTicket(chain.ticketId)} · ${formatCount(chain.transferCount)} devir`}
          chart={<TransferChainChart chain={chain} />}
          table={<TransferChainTable chain={chain} />}
        />
      )}
    </section>
  );
}
