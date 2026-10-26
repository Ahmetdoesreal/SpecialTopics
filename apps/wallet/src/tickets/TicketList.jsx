import { Button, Card, Notice } from "@campus-tickets/ui";
import { NetworkError } from "../api/walletApi.js";
import { ticketBlock } from "../transfers/transferRules.js";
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

function TicketCard({ ticket, onCheckIn, onTransfer }) {
  const { event } = ticket;
  const title = event?.name ?? ticket.event_id;
  return (
    <Card as="li" title={title} headingLevel={3} className={`wallet__ticket wallet__ticket--${ticket.status}`}>
      <p className={`wallet__badge wallet__badge--${ticket.status}`}>{STATUS_LABELS[ticket.status] ?? ticket.status}</p>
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
      <p className="wallet__ticket-id">
        Bilet <code title={ticket.id}>{shortTicketId(ticket.id)}</code>
        {ticket.transfer_count > 0 && ` · ${ticket.transfer_count} kez devredildi`}
      </p>
      {onCheckIn && ticket.status === "assigned" && (
        <Button fullWidth onClick={() => onCheckIn(ticket)}>
          Kapıda göster
        </Button>
      )}
      {onTransfer && ticketBlock(ticket, event) === null && (
        <Button variant="secondary" fullWidth onClick={() => onTransfer(ticket)}>
          Devret
        </Button>
      )}
    </Card>
  );
}

/** The holder's tickets from GET /tickets?holder_pubkey=, as cards. */
export function TicketList({ api, publicKey, onCheckIn, onTransfer }) {
  const { status, tickets, error, refresh } = useTickets(api, publicKey);
  const busy = status === "loading" || status === "refreshing";

  return (
    <section className="wallet__tickets" aria-labelledby="wallet-tickets-title" aria-busy={busy}>
      <div className="wallet__tickets-header">
        <h2 id="wallet-tickets-title">Biletlerim</h2>
        <Button variant="secondary" onClick={refresh} disabled={busy}>
          {busy ? "Yükleniyor…" : "Yenile"}
        </Button>
      </div>
      {status === "error" && (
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
          Henüz biletiniz yok. Bilet alırken aşağıdaki anahtarı organizatöre okutun.
        </p>
      )}
      {tickets.length > 0 && (
        <ul className="wallet__ticket-list">
          {tickets.map((ticket) => (
            <TicketCard key={ticket.id} ticket={ticket} onCheckIn={onCheckIn} onTransfer={onTransfer} />
          ))}
        </ul>
      )}
    </section>
  );
}
