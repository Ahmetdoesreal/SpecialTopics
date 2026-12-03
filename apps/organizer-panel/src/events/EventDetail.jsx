import { Button, SelectField, Table, TextField } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { shortKey } from "../assign/holderKey.js";
import { TxLink } from "../chain/TxLink.jsx";
import { txidOf } from "../chain/explorer.js";
import { ticketLabel } from "../reissue/lostTicket.js";
import { failureNotice } from "./serverErrors.js";
import { searchTickets } from "./filters.js";
import { TICKET_FILTERS, filterTickets, sortTickets, summarizeTickets } from "./ticketSummary.js";
import { RetryNotice } from "../layout/RetryNotice.jsx";
import { TransactionHistory } from "../history/TransactionHistory.jsx";

export const TICKET_STATUS_TEXT = Object.freeze({
  unassigned: "Atanmamış",
  assigned: "Satıldı",
  used: "Kullanıldı",
  void: "Geçersiz",
});

const TIME = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});

const percent = (ratio) =>
  ratio === null ? "—" : new Intl.NumberFormat("tr-TR", { style: "percent", maximumFractionDigits: 0 }).format(ratio);

/**
 * GET /tickets?event_id= for one event, polled every `pollMs` while shown so
 * sales, transfers and gate entries appear without a manual refresh.
 */
export function useEventTickets(api, eventId, { pollMs = 10000 } = {}) {
  const [state, setState] = useState({ status: "idle", tickets: [], error: null, at: null });
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!eventId) return;
    const id = ++request.current;
    setState((s) => ({ ...s, status: s.at ? "refreshing" : "loading" }));
    try {
      const tickets = await api.listTickets({ event_id: eventId });
      if (id === request.current) setState({ status: "ready", tickets, error: null, at: Date.now() });
    } catch (error) {
      if (id === request.current) setState((s) => ({ ...s, status: "error", error }));
    }
  }, [api, eventId]);

  useEffect(() => {
    setState({ status: "idle", tickets: [], error: null, at: null });
    refresh();
    if (!eventId || !pollMs) return () => (request.current += 1);
    const timer = setInterval(refresh, pollMs);
    return () => {
      clearInterval(timer);
      request.current += 1;
    };
  }, [eventId, pollMs, refresh]);

  return { ...state, refresh };
}

/** One event's tickets: what was sold, transferred and used, live from the API. */
export function EventDetail({ api, events, pollMs, explorer }) {
  const minted = events.filter((e) => e.status === "minted" || e.status === "finished");
  const [eventId, setEventId] = useState("");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const event = minted.find((e) => e.id === eventId) ?? minted[0] ?? null;
  const { status, tickets, error, at, refresh } = useEventTickets(api, event?.id, { pollMs });

  if (minted.length === 0) {
    return <p className="panel__hint">Biletleri basılmış bir etkinlik yok. Önce bir etkinliği mint edin.</p>;
  }

  const summary = summarizeTickets(tickets, event);
  const found = searchTickets(tickets, query);
  const shown = sortTickets(filterTickets(found, filter));
  const narrowed = filter !== "all" || query.trim() !== "";
  const clear = () => {
    setFilter("all");
    setQuery("");
  };
  // A failed poll keeps the last tickets on screen (PANEL-09) and says how old they are.
  const failure = status === "error" ? failureNotice(error, at ? "Biletler yenilenemedi." : "Biletler alınamadı.") : null;
  const tiles = [
    ["minted", "Basılan", summary.minted],
    ["sold", "Satılan", summary.sold],
    ["transferred", "Devredilen", summary.transferred],
    ["used", "Kullanılan", summary.used],
    ["turnout", "Kapıdan geçen", percent(summary.turnout)],
  ];

  return (
    <div className="panel__detail" aria-busy={status === "loading" || status === "refreshing"}>
      <div className="panel__row">
        <SelectField
          id="detail-event"
          label="Etkinlik"
          value={event.id}
          onChange={(e) => {
            setEventId(e.target.value);
            clear();
          }}
          options={minted.map((e) => ({ value: e.id, label: e.name }))}
        />
        <Button variant="secondary" onClick={refresh} disabled={status === "loading" || status === "refreshing"}>
          Yenile
        </Button>
      </div>
      {failure && (
        <RetryNotice title={failure.title} onRetry={refresh} tone={at ? "warning" : failure.tone}>
          {failure.message}
          {at && (
            <>
              {" "}
              Gösterilen biletler <time dateTime={new Date(at).toISOString()}>{TIME.format(at)}</time> verisi.
            </>
          )}
        </RetryNotice>
      )}
      {status === "loading" && (
        <p className="panel__hint" role="status">
          Biletler yükleniyor…
        </p>
      )}
      {at && (
        <>
          <dl className="panel__tiles">
            {tiles.map(([key, label, value]) => (
              <div key={key} className="panel__tile" data-tile={key}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="panel__hint">
            Kapasite {summary.capacity ?? "—"} · {summary.unassigned} bilet atanmayı bekliyor
            {summary.void > 0 && ` · ${summary.void} bilet geçersiz`} · son güncelleme{" "}
            <time dateTime={new Date(at).toISOString()}>{TIME.format(at)}</time>
          </p>
          {tickets.length === 0 ? (
            <p className="panel__hint panel__empty">
              Bu etkinlik için bilet bulunamadı. Mint işlemi henüz onaylanmamış olabilir; biraz sonra yenileyin.
            </p>
          ) : (
            <>
              <TextField
                id="detail-search"
                label="Bilet ara"
                type="search"
                placeholder="#12, bilet kimliği ya da sahibin anahtarı"
                hint="Numara, kimlik ya da anahtar parçası (en az 4 karakter)."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="panel__filters" role="group" aria-label="Bilet süzgeci">
                {TICKET_FILTERS.map((f) => (
                  <Button
                    key={f.key}
                    variant={filter === f.key ? "primary" : "secondary"}
                    aria-pressed={filter === f.key}
                    onClick={() => setFilter(f.key)}
                  >
                    {f.label} ({filterTickets(found, f.key).length})
                  </Button>
                ))}
              </div>
              <div className="panel__filter-summary">
                <p className="panel__hint" role="status" aria-live="polite">
                  {narrowed ? `${tickets.length} biletten ${shown.length} tanesi gösteriliyor.` : `${tickets.length} bilet.`}
                </p>
                {narrowed && (
                  <Button variant="secondary" onClick={clear}>
                    Süzgeci temizle
                  </Button>
                )}
              </div>
            </>
          )}
          {tickets.length === 0 ? null : shown.length === 0 ? (
            <p className="panel__hint panel__empty">
              {query.trim() ? "Aramaya ve süzgece uyan bilet yok." : "Bu süzgece uyan bilet yok."}
            </p>
          ) : (
            <Table className="panel__table" aria-label={`${event.name} biletleri`}>
              <thead>
                <tr>
                  <th scope="col">Bilet</th>
                  <th scope="col">Durum</th>
                  <th scope="col">Sahibi</th>
                  <th scope="col">Devir</th>
                  <th scope="col">Giriş</th>
                  <th scope="col">Çıktı</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => (
                  <tr key={t.id} data-status={t.status}>
                    <th scope="row">
                      <span title={t.id}>{ticketLabel(t, tickets)}</span>
                      {t.replaced_by && (
                        <small className="panel__replaced">
                          {" "}
                          → {ticketLabel(tickets.find((x) => x.id === t.replaced_by) ?? { id: t.replaced_by, replaces: t.id }, tickets)}
                        </small>
                      )}
                    </th>
                    <td>{TICKET_STATUS_TEXT[t.status] ?? t.status}</td>
                    <td>{t.holder_pubkey ? <code title={t.holder_pubkey}>{shortKey(t.holder_pubkey)}</code> : "—"}</td>
                    <td>{t.transfer_count ?? 0}</td>
                    <td>
                      {t.checked_in_at ? (
                        <time dateTime={t.checked_in_at}>{TIME.format(new Date(t.checked_in_at))}</time>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>{txidOf(t.outpoint) ? <TxLink txid={txidOf(t.outpoint)} base={explorer} /> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </>
      )}
      {api.getTransferReport && <TransactionHistory api={api} event={event} explorer={explorer} />}
    </div>
  );
}
