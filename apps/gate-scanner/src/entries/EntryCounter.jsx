import { Check, X } from "lucide-react";
import { Button, Card } from "@campus-tickets/ui";
import { useState } from "react";
import { REASON_TEXT } from "../checkin/parseResponse.js";
import { recentRate, shortTicket } from "./entryLog.js";

export const VISIBLE_ENTRIES = 10;

const TIME = new Intl.DateTimeFormat("tr-TR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/**
 * GATE-11: how many people this gate let in, and the last verdicts. The count is
 * this device's (per event and gate); the event-wide total is in the reports.
 */
export function EntryCounter({ log, nowMs, onReset }) {
  const [confirming, setConfirming] = useState(false);
  const pace = recentRate(log, nowMs);
  const shown = log.recent.slice(0, VISIBLE_ENTRIES);
  return (
    <Card title="Giriş sayacı">
      <div className="gate-count" aria-live="polite">
        <p className="gate-count__main">
          <span className="gate-count__number" data-testid="entry-count">
            {log.accepted}
          </span>{" "}
          giriş
        </p>
        <p className="gate__hint">
          {log.rejected} red · son 15 dakikada {pace} giriş
          {log.offline > 0 && ` · ${log.offline} çevrimdışı doğrulandı`}
        </p>
      </div>
      {shown.length === 0 ? (
        <p className="gate__hint">Henüz giriş yok.</p>
      ) : (
        <ol className="gate-entries" aria-label="Son girişler">
          {shown.map((entry, index) => (
            <li
              key={`${entry.at}-${index}`}
              className={`gate-entries__item gate-entries__item--${entry.result}`}
              data-result={entry.result}
            >
              <span className="gate-entries__icon" aria-hidden="true">
                {entry.result === "accepted" ? <Check size={18} strokeWidth={1.75} /> : <X size={18} strokeWidth={1.75} />}
              </span>
              <time dateTime={new Date(entry.at).toISOString()}>{TIME.format(new Date(entry.at))}</time>
              <code title={entry.ticketId ?? undefined}>{shortTicket(entry.ticketId)}</code>
              <span className="gate-entries__what">
                {entry.result === "accepted" ? "Girdi" : (REASON_TEXT[entry.reason] ?? "Reddedildi")}
                {entry.offline && " (çevrimdışı)"}
              </span>
            </li>
          ))}
        </ol>
      )}
      {confirming ? (
        <div className="gate__actions" role="group" aria-label="Sayacı sıfırlamayı onayla">
          <span>Bu cihazdaki sayaç ve liste silinecek; zincirdeki girişler etkilenmez.</span>
          <Button
            variant="danger"
            onClick={() => {
              onReset();
              setConfirming(false);
            }}
          >
            Sıfırla
          </Button>
          <Button variant="secondary" onClick={() => setConfirming(false)}>
            Vazgeç
          </Button>
        </div>
      ) : (
        log.accepted + log.rejected > 0 && (
          <div className="gate__actions">
            <Button variant="secondary" onClick={() => setConfirming(true)}>
              Sayacı sıfırla…
            </Button>
          </div>
        )
      )}
    </Card>
  );
}
