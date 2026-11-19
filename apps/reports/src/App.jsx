import { useMemo, useState } from "react";
import { SelectField } from "@campus-tickets/ui";
import { ChartCard } from "./ChartCard.jsx";
import { ColumnChart } from "./charts/ColumnChart.jsx";
import { DataTable } from "./charts/DataTable.jsx";
import { GroupedColumnChart } from "./charts/GroupedColumnChart.jsx";
import { SERIES_COLORS } from "./charts/palette.js";
import { SAMPLE_REPORT } from "./data/sample.js";
import { StatTiles } from "./StatTiles.jsx";
import {
  checkinsFor,
  eventsByDate,
  formatCount,
  formatDate,
  formatHour,
  formatPercent,
  isPast,
  METRIC_LABELS,
  METRICS,
  totals,
} from "./data/report.js";

const SERIES = METRICS.map((key) => ({ key, label: METRIC_LABELS[key], color: SERIES_COLORS[key] }));

/**
 * Report screen: headline totals, tickets per event, check-ins by hour.
 * "Past" is judged at the report's own `generated_at`, so the numbers and
 * the attendance rate always describe the same moment.
 */
export function App({ report = SAMPLE_REPORT, live = false, onOpenEvent }) {
  const now = Date.parse(report.generated_at);
  const events = useMemo(() => eventsByDate(report), [report]);
  const withCheckins = events.filter((e) => checkinsFor(report, e.event_id).length > 0);
  const [selected, setSelected] = useState(withCheckins.at(-1)?.event_id ?? "");
  const hourly = checkinsFor(report, selected);
  const selectedEvent = events.find((e) => e.event_id === selected);

  return (
    <div className="reports">
      <header className="reports__header">
        <h1>Raporlar</h1>
        <p className="reports__hint">
          {live ? "Canlı veri" : "Örnek veri"} · {formatDate(report.generated_at)} itibarıyla
        </p>
      </header>
      <main className="reports__main">
        <StatTiles totals={totals(report, now)} />

        {onOpenEvent && events.length > 0 && (
          <nav className="reports__event-links" aria-label="Etkinlik ayrıntıları">
            {events.map((e) => (
              <button key={e.event_id} type="button" className="reports__link" onClick={() => onOpenEvent(e.event_id)}>
                {e.name} ayrıntısı
              </button>
            ))}
          </nav>
        )}

        <ChartCard
          title="Etkinlik başına biletler"
          subtitle="Üretilen, en az bir kez transfer edilen ve kapıda kullanılan biletler"
          chart={
            <GroupedColumnChart
              title="Etkinlik başına üretilen, transfer edilen ve kullanılan biletler"
              series={SERIES}
              groups={events.map((e) => ({
                key: e.event_id,
                label: e.name,
                values: Object.fromEntries(METRICS.map((m) => [m, e[m]])),
              }))}
            />
          }
          table={
            <DataTable
              caption="Etkinlik başına biletler"
              columns={[
                { key: "name", label: "Etkinlik" },
                { key: "date", label: "Tarih" },
                ...METRICS.map((m) => ({ key: m, label: METRIC_LABELS[m], numeric: true })),
                { key: "attendance", label: "Katılım", numeric: true },
              ]}
              rows={events.map((e) => ({
                key: e.event_id,
                name: onOpenEvent ? (
                  <button type="button" className="reports__link" onClick={() => onOpenEvent(e.event_id)}>
                    {e.name}
                  </button>
                ) : (
                  e.name
                ),
                date: formatDate(e.starts_at),
                ...Object.fromEntries(METRICS.map((m) => [m, formatCount(e[m])])),
                attendance: isPast(e, now) && e.minted > 0 ? formatPercent(e.used / e.minted) : "—",
              }))}
            />
          }
        />

        {withCheckins.length > 0 && (
          <ChartCard
            title="Saatlik check-in"
            subtitle={selectedEvent && formatDate(selectedEvent.starts_at)}
            controls={
              <SelectField
                label="Etkinlik"
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
                options={withCheckins.map((e) => ({ value: e.event_id, label: e.name }))}
              />
            }
            chart={
              <ColumnChart
                title={`${selectedEvent?.name ?? ""} için saatlik check-in sayısı`}
                valueLabel="check-in"
                points={hourly.map((row) => ({
                  key: row.hour,
                  label: formatHour(row.hour),
                  value: row.count,
                }))}
              />
            }
            table={
              <DataTable
                caption={`${selectedEvent?.name ?? ""} · saatlik check-in`}
                columns={[
                  { key: "hour", label: "Saat" },
                  { key: "count", label: "Check-in", numeric: true },
                ]}
                rows={hourly.map((row) => ({
                  key: row.hour,
                  hour: formatHour(row.hour),
                  count: formatCount(row.count),
                }))}
              />
            }
          />
        )}
      </main>
    </div>
  );
}
