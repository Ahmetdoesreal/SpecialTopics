import { Button, SelectField } from "@campus-tickets/ui";
import { useState } from "react";
import { EVENT_STATUSES, STATUS_HINTS, countByStatus, formatEventRange, statusLabel } from "./eventStatus.js";
import { formatMoney } from "./money.js";
import { StatusBadge } from "./StatusBadge.jsx";
import { LabelledTable } from "../layout/LabelledTable.jsx";
import { RetryNotice } from "../layout/RetryNotice.jsx";
import { accessProblemText } from "./serverErrors.js";

/** All events with their status badge; filter by status. */
export function EventList({ status, events, error, refresh }) {
  const [filter, setFilter] = useState("all");
  const counts = countByStatus(events);
  const shown = filter === "all" ? events : events.filter((event) => event.status === filter);
  const options = [
    { value: "all", label: `Tümü (${events.length})` },
    ...EVENT_STATUSES.map((value) => ({ value, label: `${statusLabel(value)} (${counts[value]})` })),
  ];

  return (
    <div className="panel__events">
      <div className="panel__events-toolbar">
        <SelectField
          label="Durum"
          options={options}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <Button variant="secondary" onClick={refresh}>
          Yenile
        </Button>
      </div>
      {status === "error" && (
        <RetryNotice title="Etkinlikler alınamadı." onRetry={refresh} tone="danger">
          {accessProblemText(error) ?? error?.message ?? "Bilinmeyen hata"}
        </RetryNotice>
      )}
      {status === "loading" && (
        <p className="panel__hint" role="status">
          Etkinlikler yükleniyor…
        </p>
      )}
      {status !== "loading" && shown.length === 0 && (
        <p className="panel__hint">
          {events.length === 0 ? "Henüz etkinlik yok. Yukarıdaki formla oluşturun." : "Bu durumda etkinlik yok."}
        </p>
      )}
      {shown.length > 0 && (
        <LabelledTable>
          <caption className="panel__sr-only">Etkinlikler</caption>
          <thead>
            <tr>
              <th scope="col">Etkinlik</th>
              <th scope="col">Tarih</th>
              <th scope="col">Bilet</th>
              <th scope="col">Fiyat</th>
              <th scope="col">Durum</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((event) => (
              <tr key={event.id} data-event-id={event.id}>
                <th scope="row">
                  {event.name}
                  <code className="panel__event-id">{event.id}</code>
                </th>
                <td>{formatEventRange(event.starts_at, event.ends_at)}</td>
                <td>{event.capacity}</td>
                <td>
                  {formatMoney(event.price)} {event.currency}
                </td>
                <td>
                  <StatusBadge status={event.status} />
                  <span className="panel__badge-hint">{STATUS_HINTS[event.status]}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </LabelledTable>
      )}
    </div>
  );
}
