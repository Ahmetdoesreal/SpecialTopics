import { Button, Card, Notice } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { NetworkError } from "../api/gateApi.js";
import { formatTime } from "../checkin/parseResponse.js";
import { TicketListError, downloadTicketList } from "./ticketList.js";
import { openTicketStore } from "./ticketStore.js";

const DATE = new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" });

function errorText(error) {
  if (error instanceof NetworkError) return "Sunucuya ulaşılamadı. Bağlantıyı kontrol edip tekrar deneyin.";
  if (error instanceof TicketListError) return "Sunucudan gelen liste hatalı; mevcut liste korunuyor.";
  if (error?.status === 404) return "Bu etkinlik için liste yok. Etkinlik kimliğini kontrol edin.";
  if (error?.name === "TicketStoreError") return "Liste bu cihaza kaydedilemedi.";
  return "Liste indirilemedi.";
}

/**
 * Downloaded ticket list state for one event: the stored summary, plus
 * download() which fetches, checks and replaces the event's list.
 */
export function useOfflineList(api, eventId, { openStore = openTicketStore, now = () => new Date() } = {}) {
  const [state, setState] = useState({ status: "loading", meta: null, error: null });
  const storeRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let opened = null;
    (async () => {
      try {
        opened = await openStore();
        if (cancelled) return opened.close();
        storeRef.current = opened;
        const meta = await opened.getList(eventId);
        if (!cancelled) setState({ status: "ready", meta, error: null });
      } catch (error) {
        if (!cancelled) setState({ status: "error", meta: null, error });
      }
      return undefined;
    })();
    return () => {
      cancelled = true;
      storeRef.current = null;
      opened?.close();
    };
  }, [openStore, eventId]);

  const download = useCallback(async () => {
    const store = storeRef.current;
    if (!store) return;
    setState((previous) => ({ ...previous, status: "downloading", error: null }));
    try {
      const list = await downloadTicketList(api, eventId);
      const meta = await store.replaceList(list, now());
      if (storeRef.current === store) setState({ status: "ready", meta, error: null });
    } catch (error) {
      if (storeRef.current === store) setState((previous) => ({ ...previous, status: "ready", error }));
    }
  }, [api, eventId, now]);

  return { ...state, download, store: storeRef };
}

/** Card on the check-in screen: how many tickets are on this device, and refresh. */
export function OfflineList({ api, eventId, storeOptions }) {
  return <OfflineListCard {...useOfflineList(api, eventId, storeOptions)} />;
}

/** The card alone, for a screen that already holds the list state (GATE-08). */
export function OfflineListCard({ status, meta, error, download }) {
  const busy = status === "loading" || status === "downloading";

  return (
    <Card title="Çevrimdışı bilet listesi">
      {status === "loading" && (
        <p className="gate__hint" role="status">
          Liste okunuyor…
        </p>
      )}
      {status !== "loading" && !meta && status !== "error" && (
        <p className="gate__hint">
          Bu cihazda liste yok. Kapı açılmadan önce indirin; bağlantı koparsa biletler listeden
          doğrulanır.
        </p>
      )}
      {meta && (
        <dl className="gate__facts">
          <dt>Bilet</dt>
          <dd>{meta.count}</dd>
          <dt>Liste zamanı</dt>
          <dd>{DATE.format(new Date(meta.generated_at))}</dd>
          {meta.block_height !== null && (
            <>
              <dt>Blok</dt>
              <dd>{meta.block_height}</dd>
            </>
          )}
          <dt>İndirildi</dt>
          <dd>{formatTime(meta.downloaded_at)}</dd>
        </dl>
      )}
      {error && (
        <Notice tone="danger" title="Liste güncellenemedi.">
          {errorText(error)}
        </Notice>
      )}
      <Button variant="secondary" fullWidth onClick={download} disabled={busy || status === "error"}>
        {status === "downloading" ? "İndiriliyor…" : meta ? "Listeyi yenile" : "Bilet listesini indir"}
      </Button>
    </Card>
  );
}
