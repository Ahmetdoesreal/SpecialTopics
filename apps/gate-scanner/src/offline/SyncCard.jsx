import { Check, TriangleAlert } from "lucide-react";
import { Button, Card, Notice } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { REASON_TEXT } from "../checkin/parseResponse.js";
import { shortTicket } from "../entries/entryLog.js";
import { createSyncQueue } from "./syncQueue.js";

const TIME = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const at = (iso) => TIME.format(new Date(iso));

/** What the operator reads when sync stops or waits (GATE-09). */
export const SYNC_ERROR_TEXT = Object.freeze({
  network: "Sunucuya ulaşılamadı. Girişler cihazda duruyor; bağlantı gelince gönderilecek.",
  server: "Sunucu şu an yanıt veremiyor. Girişler cihazda duruyor; birazdan yeniden denenecek.",
  auth: "Kapı anahtarı reddedildi; girişler gönderilemedi. Ayarlardan bu kapının anahtarını girin.",
  refused: "Sunucu gönderilen girişleri kabul etmedi. Girişler cihazda duruyor; organizatöre haber verin.",
  store: "Girişler bu cihazdan okunamadı.",
  other: "Girişler gönderilemedi; beklenmedik bir hata oldu. Girişler cihazda duruyor.",
});

/** The line under a conflicting entry: why the API did not count it as the first entry. */
export function conflictText(entry, gateId) {
  const { outcome } = entry;
  if (outcome.result === "duplicate") {
    if (!outcome.first_gate_id) return "İkinci giriş: bu bilet daha önce kullanılmış.";
    const where = outcome.first_gate_id === gateId ? "bu kapıda" : `${outcome.first_gate_id} kapısında`;
    return `İkinci giriş: bu bilet ${where} ${at(outcome.first_checkin_at)} saatinde girmiş.`;
  }
  if (outcome.result === "rejected") {
    return `Sunucu reddetti: ${REASON_TEXT[outcome.reason] ?? outcome.reason ?? "bilinmeyen neden"}`;
  }
  const old = outcome.superseded;
  return `İlk giriş sayıldı: ${old.gate_id} kapısındaki ${at(old.checked_in_at)} girişinden önce.`;
}

const conflictKind = (entry) => (entry.outcome.result === "accepted" ? "superseded" : entry.outcome.result);

/**
 * The sync queue of one event and gate, plus the stored summary. `store` is the
 * ref of the open ticket store (null while it opens), `ready` true once it is.
 * Syncs when the store opens, when the API is back (`reachable` turns true),
 * when the browser says it is online, and on `sync()`.
 */
export function useSyncQueue(api, store, { eventId, gateId, ready, reachable, now, queueOptions } = {}) {
  const [state, setState] = useState({ status: "idle", error: null, retryAt: null, lastSyncAt: null });
  const [summary, setSummary] = useState(null);
  const queue = useRef(null);

  const refresh = useCallback(async () => {
    const opened = store.current;
    if (!opened) return;
    try {
      setSummary(await opened.syncSummary(eventId));
    } catch {
      setSummary(null);
    }
  }, [store, eventId]);

  useEffect(() => {
    if (!ready || !store.current) return undefined;
    const created = createSyncQueue({
      api,
      store: store.current,
      eventId,
      gateId,
      now,
      ...queueOptions,
      onChange: (next) => {
        setState(next);
        if (next.status !== "syncing") refresh();
      },
    });
    queue.current = created;
    refresh();
    const online = () => created.sync();
    globalThis.addEventListener?.("online", online);
    return () => {
      globalThis.removeEventListener?.("online", online);
      created.close();
      if (queue.current === created) queue.current = null;
    };
  }, [api, store, ready, eventId, gateId]);

  useEffect(() => {
    if (ready && reachable) queue.current?.sync();
  }, [ready, reachable]);

  const sync = useCallback(() => queue.current?.sync(), []);
  return { state, summary, sync, refresh };
}

/** GATE-09: offline entries waiting for the API, and the ones it did not count as first. */
export function SyncCard({ state, summary, sync, gateId, nowMs }) {
  if (!summary || summary.pending + summary.synced + summary.unsendable === 0) return null;
  const syncing = state.status === "syncing";
  const waitSeconds = state.retryAt ? Math.max(0, Math.ceil((state.retryAt - nowMs) / 1000)) : null;
  return (
    <Card title="Çevrimdışı girişlerin senkronu">
      <dl className="gate__facts" aria-live="polite">
        <dt>Bekleyen</dt>
        <dd data-testid="sync-pending">{summary.pending}</dd>
        <dt>Gönderilen</dt>
        <dd data-testid="sync-synced">{summary.synced}</dd>
        {state.lastSyncAt && (
          <>
            <dt>Son senkron</dt>
            <dd>{at(state.lastSyncAt)}</dd>
          </>
        )}
      </dl>
      {syncing && (
        <p className="gate__hint" role="status">
          Gönderiliyor…
        </p>
      )}
      {state.error && !syncing && (
        <Notice tone={state.status === "stopped" ? "danger" : "warning"} title="Girişler gönderilemedi.">
          {SYNC_ERROR_TEXT[state.error.kind] ?? SYNC_ERROR_TEXT.network}
          {state.status === "waiting" && waitSeconds !== null && ` Yeniden deneme: ${waitSeconds} sn sonra.`}
        </Notice>
      )}
      {summary.unsendable > 0 && (
        <p className="gate__hint">
          {summary.unsendable} giriş uygulamanın eski sürümünde kaydedildi; imzası olmadığı için gönderilemiyor.
        </p>
      )}
      {summary.conflicts.length > 0 && (
        <>
          <h3 className="gate-sync__title">Çakışmalar ({summary.conflicts.length})</h3>
          <ul className="gate-entries" aria-label="Çakışan girişler">
            {summary.conflicts.map((entry) => (
              <li
                key={entry.ticket_id}
                className={`gate-entries__item gate-sync__item--${conflictKind(entry)}`}
                data-conflict={conflictKind(entry)}
              >
                <span className="gate-entries__icon" aria-hidden="true">
                  {conflictKind(entry) === "superseded" ? (
                    <Check size={18} strokeWidth={1.75} />
                  ) : (
                    <TriangleAlert size={18} strokeWidth={1.75} />
                  )}
                </span>
                <time dateTime={entry.at}>{at(entry.at)}</time>
                <code title={entry.ticket_id}>{shortTicket(entry.ticket_id)}</code>
                <span className="gate-entries__what">{conflictText(entry, gateId)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <Button variant="secondary" fullWidth busy={syncing} disabled={syncing || summary.pending === 0} onClick={sync}>
        {syncing ? "Gönderiliyor…" : "Şimdi gönder"}
      </Button>
    </Card>
  );
}
