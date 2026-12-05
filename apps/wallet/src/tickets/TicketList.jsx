import { Button, Card, Notice } from "@campus-tickets/ui";
import { useEffect, useRef } from "react";
import { NetworkError } from "../api/walletApi.js";
import { SouvenirControl } from "../souvenir/SouvenirControl.jsx";
import { ticketBlock } from "../transfers/transferRules.js";
import { ATTENDANCE, attendance, splitTickets } from "./pastTickets.js";
import { CollectionActions } from "../collection/CollectionActions.jsx";
import { TicketHistory } from "./TicketHistory.jsx";
import { TicketProof } from "../chain/TicketProof.jsx";
import { TICKET_STATES, ticketState } from "./ticketState.js";
import { useTickets } from "./useTickets.js";

export const STATUS_LABELS = {
  assigned: "Kullanılmamış",
  used: "Kullanıldı",
  void: "Geçersiz",
  unassigned: "Atanmamış",
};

const DATE_FORMAT = new Intl.DateTimeFormat("tr-TR", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "Europe/Istanbul",
});

export function formatEventDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : DATE_FORMAT.format(date);
}

/** Short form of a mint outpoint for display: first 8 hex of the txid and the vout. */
export function shortTicketId(id) {
  const [txid, vout] = id.split(":");
  return `${txid.slice(0, 8)}…:${vout}`;
}

function TicketCard({ ticket, onCheckIn, onTransfer, api, publicKey, nowMs, offline }) {
  const { event } = ticket;
  const title = event?.name ?? ticket.event_id;
  const state = ticketState(ticket, nowMs);
  return (
    <Card as="li" title={title} headingLevel={3} className={`wallet__ticket wallet__ticket--${ticket.status}`}>
      <p className={`wallet__badge wallet__badge--${ticket.status}`} data-state={state}>
        {TICKET_STATES[state]?.label ?? STATUS_LABELS[ticket.status] ?? ticket.status}
      </p>
      {event ? (
        <dl className="wallet__facts">
          <dt>Tarih</dt>
          <dd>
            <time dateTime={event.starts_at}>{formatEventDate(event.starts_at)}</time>
          </dd>
          {event.venue && (
            <>
              <dt>Yer</dt>
              <dd>{event.venue}</dd>
            </>
          )}
        </dl>
      ) : (
        <p className="wallet__hint">Etkinlik bilgisi alınamadı.</p>
      )}
      <div className="wallet__stack">
        {onCheckIn && ticket.status === "assigned" && (
          <Button fullWidth onClick={() => onCheckIn(ticket)}>
            Kapıda göster
          </Button>
        )}
        {onTransfer && ticketBlock(ticket, event) === null && (
          <Button variant="secondary" fullWidth onClick={() => onTransfer(ticket)} disabled={offline}>
            {offline ? "Devret (bağlantı gerekli)" : "Devret"}
          </Button>
        )}
        {api?.getTicket && <TicketHistory api={api} ticketId={ticket.id} publicKey={publicKey} />}
      </div>
      {/* WALLET-16: the stub below the perforation: which output holds the ticket, and its proof. */}
      <div className="wallet__stub">
        <p className="wallet__ticket-id">
          Bilet <code title={ticket.id}>{shortTicketId(ticket.id)}</code>
          {ticket.transfer_count > 0 && ` · ${ticket.transfer_count} kez devredildi`}
        </p>
        {ticket.status === "assigned" && <TicketProof outpoint={ticket.outpoint} />}
      </div>
    </Card>
  );
}

const ENTRY_FORMAT = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});

/** A ticket for an event that has ended: no actions, only whether the holder came. */
function PastTicketCard({ ticket, api, publicKey, nowMs, signSouvenir }) {
  const kind = attendance(ticket);
  const state = ticketState(ticket, nowMs);
  const { label, icon } = ATTENDANCE[kind];
  return (
    <Card
      as="li"
      title={ticket.event.name}
      headingLevel={3}
      className={`wallet__ticket wallet__ticket--past wallet__ticket--${kind}`}
    >
      <p className={`wallet__badge wallet__badge--${kind}`} data-attendance={kind}>
        <span aria-hidden="true">{icon} </span>
        {label}
      </p>
      {state === "souvenir" && (
        <p className="wallet__badge wallet__badge--souvenir" data-state="souvenir">
          {TICKET_STATES.souvenir.label}
        </p>
      )}
      <dl className="wallet__facts">
        <dt>Tarih</dt>
        <dd>
          <time dateTime={ticket.event.starts_at}>{formatEventDate(ticket.event.starts_at)}</time>
        </dd>
        {ticket.checked_in_at && (
          <>
            <dt>Giriş</dt>
            <dd>
              <time dateTime={ticket.checked_in_at}>
                {ENTRY_FORMAT.format(new Date(ticket.checked_in_at))}
              </time>
            </dd>
          </>
        )}
      </dl>
      <p className="wallet__ticket-id">
        Bilet <code title={ticket.id}>{shortTicketId(ticket.id)}</code>
      </p>
      {api?.getSouvenir && state === "souvenir" && (
        <SouvenirControl api={api} ticketId={ticket.id} signSouvenir={signSouvenir} />
      )}
      {api?.getTicket && <TicketHistory api={api} ticketId={ticket.id} publicKey={publicKey} />}
    </Card>
  );
}

/**
 * The holder's tickets from GET /tickets?holder_pubkey=, as cards: upcoming
 * ones with their actions, then tickets of past events with the attended badge.
 */
const SAVED_FORMAT = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});

/** "son güncelleme" text for a saved list (WALLET-06). */
export function savedAtText(savedAt) {
  return Number.isFinite(savedAt) ? SAVED_FORMAT.format(new Date(savedAt)) : "bilinmiyor";
}

export function TicketList({
  api,
  publicKey,
  onCheckIn,
  onTransfer,
  signSouvenir,
  now = Date.now,
  cache = null,
  refreshSignal = 0,
}) {
  const { status, tickets: all, error, refresh, offline, savedAt } = useTickets(api, publicKey, { cache, now });
  // A received transfer (WALLET-12) bumps refreshSignal: load the list again.
  const firstSignal = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal !== firstSignal.current) refresh();
  }, [refreshSignal, refresh]);
  const busy = status === "loading" || status === "refreshing";
  const nowMs = now();
  const { current: tickets, past } = splitTickets(all, nowMs);

  return (
    <section className="wallet__tickets" aria-labelledby="wallet-tickets-title" aria-busy={busy}>
      <div className="wallet__tickets-header">
        <h2 id="wallet-tickets-title">Biletlerim</h2>
        <Button variant="secondary" onClick={refresh} disabled={busy}>
          {busy ? "Yükleniyor…" : "Yenile"}
        </Button>
      </div>
      {offline && (
        <Notice tone="warning" title="Çevrimdışı.">
          Son kaydedilen biletler gösteriliyor (son güncelleme:{" "}
          <time dateTime={new Date(savedAt).toISOString()}>{savedAtText(savedAt)}</time>). Kapıda giriş
          bağlantısız da çalışır; devir için bağlantı gerekir. Bağlantı gelince liste kendiliğinden yenilenir.
        </Notice>
      )}
      {status === "error" && !offline && (
        <Notice tone="danger" title="Biletler alınamadı.">
          {error instanceof NetworkError
            ? "Sunucuya ulaşılamadı. İnternet bağlantınızı kontrol edip yenileyin."
            : "Sunucu isteği yanıtlayamadı. Biraz sonra yenileyin."}
        </Notice>
      )}
      {status === "loading" && (
        <p className="wallet__hint" role="status">
          Biletler yükleniyor…
        </p>
      )}
      {status !== "loading" && status !== "error" && tickets.length === 0 && (
        <p className="wallet__hint">
          {past.length > 0
            ? "Yaklaşan bir etkinlik biletiniz yok."
            : "Henüz biletiniz yok. Bilet alırken aşağıdaki anahtarı organizatöre okutun."}
        </p>
      )}
      {tickets.length > 0 && (
        <ul className="wallet__ticket-list">
          {tickets.map((ticket) => (
            <TicketCard
              key={ticket.id}
              ticket={ticket}
              onCheckIn={onCheckIn}
              onTransfer={onTransfer}
              api={api}
              publicKey={publicKey}
              nowMs={nowMs}
              offline={offline}
            />
          ))}
        </ul>
      )}
      {past.length > 0 && (
        <section className="wallet__past" aria-labelledby="wallet-past-title">
          <h2 id="wallet-past-title">Geçmiş etkinlikler</h2>
          <p className="wallet__hint">
            {past.filter((t) => attendance(t) === "attended").length} etkinliğe katıldınız.
          </p>
          <ul className="wallet__ticket-list">
            {past.map((ticket) => (
              <PastTicketCard
                key={ticket.id}
                ticket={ticket}
                api={api}
                publicKey={publicKey}
                nowMs={nowMs}
                signSouvenir={signSouvenir}
              />
            ))}
          </ul>
          <CollectionActions tickets={past} nowMs={nowMs} />
        </section>
      )}
    </section>
  );
}
