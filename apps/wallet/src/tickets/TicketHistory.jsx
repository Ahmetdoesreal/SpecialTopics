import { Button, Notice } from "@campus-tickets/ui";
import { useState } from "react";
import { NetworkError } from "../api/walletApi.js";
import { historyRows } from "./ticketState.js";

const WHEN = new Intl.DateTimeFormat("tr-TR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Istanbul",
});

const shortKey = (key) => `${key.slice(0, 8)}…${key.slice(-4)}`;

/**
 * "Geçmişi göster": loads GET /tickets/{id} on demand and lists every output the
 * ticket has had, mint to current holder, with dates, holders and prices.
 */
export function TicketHistory({ api, ticketId, publicKey }) {
  const [state, setState] = useState({ status: "closed" });

  async function open() {
    setState({ status: "loading" });
    try {
      const ticket = await api.getTicket(ticketId);
      setState({ status: "ready", rows: historyRows(ticket.history, publicKey) });
    } catch (error) {
      setState({ status: "error", error });
    }
  }

  if (state.status === "closed") {
    return (
      <Button variant="secondary" fullWidth onClick={open}>
        Geçmişi göster
      </Button>
    );
  }
  return (
    <section className="wallet__history" aria-label="Bilet geçmişi" aria-busy={state.status === "loading"}>
      {state.status === "loading" && (
        <p className="wallet__hint" role="status">
          Geçmiş yükleniyor…
        </p>
      )}
      {state.status === "error" && (
        <Notice tone="danger" title="Geçmiş alınamadı.">
          {state.error instanceof NetworkError ? "Sunucuya ulaşılamadı." : "Sunucu isteği yanıtlayamadı."}{" "}
          <Button variant="secondary" onClick={open}>
            Tekrar dene
          </Button>
        </Notice>
      )}
      {state.status === "ready" && state.rows.length === 0 && (
        <p className="wallet__hint">Bu bilet için kayıtlı işlem yok.</p>
      )}
      {state.status === "ready" && state.rows.length > 0 && (
        <ol className="wallet__history-list">
          {state.rows.map((row) => (
            <li key={row.key} data-kind={row.kind} className={row.current ? "wallet__history-current" : undefined}>
              <strong>{row.label}</strong>
              {row.at && (
                <>
                  {" · "}
                  <time dateTime={row.at}>{WHEN.format(new Date(row.at))}</time>
                </>
              )}
              {row.price !== null && ` · ${row.price} ₺`}
              <br />
              <span className="wallet__hint">
                {row.holder ? (row.mine ? "Sahibi: siz" : `Sahibi: ${shortKey(row.holder)}`) : "Kulüpte"}
                {row.current && " · güncel"} · işlem <code title={row.txid}>{row.txid.slice(0, 8)}…</code>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
