import { Button, SelectField, TextField } from "@campus-tickets/ui";
import { useState } from "react";
import { EVENT_STATUSES, STATUS_HINTS, countByStatus, formatEventRange, statusLabel } from "./eventStatus.js";
import { EMPTY_EVENT_FILTER, WHEN_OPTIONS, activeFilters, filterEvents } from "./filters.js";
import { formatMoney } from "./money.js";
import { StatusBadge } from "./StatusBadge.jsx";
import { LabelledTable } from "../layout/LabelledTable.jsx";
import { RetryNotice } from "../layout/RetryNotice.jsx";
import { accessProblemText } from "./serverErrors.js";

const TIME = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Istanbul" });

/**
 * All events with their status badge; search by name or id, filter by date and
 * status (PANEL-09). A failed refresh keeps the last list on screen and says so.
 */
export function EventList({ status, events, error, refresh, loadedAt = null, now = Date.now }) {
  const [filter, setFilter] = useState(EMPTY_EVENT_FILTER);
  const counts = countByStatus(events);
  const shown = filterEvents(events, filter, now());
  const active = activeFilters(filter);
  const set = (key) => (event) => setFilter((f) => ({ ...f, [key]: event.target.value }));
  const options = [
    { value: "all", label: `Tümü (${events.length})` },
    ...EVENT_STATUSES.map((value) => ({ value, label: `${statusLabel(value)} (${counts[value]})` })),
  ];
  const failed = status === "error";
  const stale = failed && events.length > 0;
  const reason = accessProblemText(error) ?? error?.message ?? "Bilinmeyen hata";

  return (
    <div className="panel__events">
      <div className="panel__events-toolbar">
        <TextField
          label="Ara"
          type="search"
          placeholder="Ad ya da kimlik"
          value={filter.query}
          onChange={set("query")}
        />
        <SelectField label="Tarih" options={WHEN_OPTIONS} value={filter.when} onChange={set("when")} />
        <SelectField label="Durum" options={options} value={filter.status} onChange={set("status")} />
        <Button variant="secondary" onClick={refresh}>
          Yenile
        </Button>
      </div>
      {failed && (
        <RetryNotice
          title={stale ? "Liste yenilenemedi; son alınan liste gösteriliyor." : "Etkinlikler alınamadı."}
          onRetry={refresh}
          tone={stale ? "warning" : "danger"}
        >
          {reason}
          {stale && loadedAt && (
            <>
              {" "}
              (Son başarılı yükleme: <time dateTime={new Date(loadedAt).toISOString()}>{TIME.format(loadedAt)}</time>.)
            </>
          )}
        </RetryNotice>
      )}
      {status === "loading" && events.length === 0 && (
        <p className="panel__hint" role="status">
          Etkinlikler yükleniyor…
        </p>
      )}
      {events.length > 0 && (
        <div className="panel__filter-summary">
          <p className="panel__hint" role="status" aria-live="polite">
            {active > 0 ? `${events.length} etkinlikten ${shown.length} tanesi gösteriliyor.` : `${events.length} etkinlik.`}
          </p>
          {active > 0 && (
            <Button variant="secondary" onClick={() => setFilter(EMPTY_EVENT_FILTER)}>
              Süzgeçleri temizle ({active})
            </Button>
          )}
        </div>
      )}
      {status === "ready" && events.length === 0 && (
        <p className="panel__hint panel__empty">Henüz etkinlik yok. Yukarıdaki formla oluşturun.</p>
      )}
      {events.length > 0 && shown.length === 0 && (
        <p className="panel__hint panel__empty">
          Süzgeçlere uyan etkinlik yok. Aramayı değiştirin ya da süzgeçleri temizleyin.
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
