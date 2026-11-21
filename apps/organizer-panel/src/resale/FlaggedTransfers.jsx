import { Button, Notice } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../api/mockApi.js";
import { shortKey } from "../assign/holderKey.js";
import { TxLink } from "../chain/TxLink.jsx";
import { failureNotice } from "../events/serverErrors.js";
import { formatMoney } from "../events/money.js";

// Flagged transfers (API-08): a holder signed the transfer PSBT, but the ticket's
// history looked unusual, so the club did not co-sign. The organizer approves
// (the club co-signs and broadcasts) or rejects (the ticket stays with its holder).

export const FLAG_TEXT = Object.freeze({
  rapid_resale: "Hızlı yeniden satış: bilet bir saatten kısa süre önce el değiştirdi.",
  bounce_back: "Geri dönüş: alıcı bu bileti daha önce tutmuştu.",
  bulk_buyer: "Toplu alıcı: alıcının bu etkinlikte zaten 4 ya da daha çok bileti var.",
});

const TIME = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});

const ACTION = { approve: "Devir onaylanamadı.", reject: "Devir reddedilemedi." };

/** What went wrong with a decision, in the organizer's words. */
export function decisionError(error, action) {
  const title = ACTION[action];
  if (error instanceof ApiError) {
    if (error.status === 409 && error.problem?.code === "ticket_changed") {
      return { tone: "danger", title, message: "Bilet bu arada başka bir işlemle taşındı." };
    }
    if (error.status === 409 || error.status === 404) {
      return {
        tone: "warning",
        title,
        message: "Bu istek artık onay beklemiyor; başka bir organizatör karar vermiş olabilir.",
      };
    }
    if (error.status === 422) {
      return {
        tone: "danger",
        title,
        message: "Devir artık kurallara uymuyor (bilet kullanılmış ya da devir hakkı dolmuş olabilir).",
      };
    }
    if (error.status === 502) {
      return {
        tone: "danger",
        title,
        message: "Zincir işlemi yapılamadı; istek onay bekliyor olarak kaldı. Biraz sonra tekrar deneyin.",
      };
    }
  }
  return failureNotice(error, title);
}

function eventName(transfer, events) {
  const [txid] = transfer.ticket_id.split(":");
  return events.find((e) => e.mint_txid === txid)?.name ?? null;
}

function useFlaggedTransfers(api, pollMs, enabled) {
  const [state, setState] = useState({ status: "loading", items: [], error: null });
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const { items } = await api.listTransfers({ status: "flagged" });
      if (id === request.current) setState({ status: "ready", items, error: null });
    } catch (error) {
      if (id === request.current) setState((s) => ({ ...s, status: "error", error }));
    }
  }, [api]);
  useEffect(() => {
    if (!enabled) {
      setState({ status: "locked", items: [], error: null });
      return () => (request.current += 1);
    }
    refresh();
    if (!pollMs) return () => (request.current += 1);
    const timer = setInterval(refresh, pollMs);
    return () => {
      clearInterval(timer);
      request.current += 1;
    };
  }, [enabled, pollMs, refresh]);
  return { ...state, refresh };
}

function TransferRow({ transfer, events, explorer, busy, onDecide }) {
  const [confirming, setConfirming] = useState(null); // "approve" | "reject"
  const name = eventName(transfer, events);
  const [, vout] = transfer.ticket_id.split(":");
  return (
    <li className="flagged__item" data-transfer={transfer.id}>
      <div className="flagged__head">
        <strong>
          {name ?? "Bilet"} · #{Number(vout) + 1}
        </strong>
        <span className="flagged__meta">
          {transfer.transfer_number}. devir ·{" "}
          {transfer.price === 0 ? "Hediye" : `${formatMoney(transfer.price)} ${transfer.currency}`}
          {transfer.flagged_at && ` · ${TIME.format(new Date(transfer.flagged_at))}`}
        </span>
      </div>
      <p className="flagged__keys">
        <code title={transfer.from_pubkey}>{shortKey(transfer.from_pubkey)}</code>
        {" → "}
        <code title={transfer.to_pubkey}>{shortKey(transfer.to_pubkey)}</code>
        {transfer.txid && (
          <>
            {" · "}
            <TxLink txid={transfer.txid} base={explorer} />
          </>
        )}
      </p>
      <ul className="flagged__flags" aria-label="Bayraklar">
        {(transfer.flags ?? []).map((flag) => (
          <li key={flag.code} data-flag={flag.code}>
            {FLAG_TEXT[flag.code] ?? flag.message}
          </li>
        ))}
      </ul>
      {confirming ? (
        <div className="flagged__actions" role="group" aria-label="Kararı onayla">
          <span>
            {confirming === "approve"
              ? "Kulüp ortak imzayı atıp işlemi yayınlayacak. Bu geri alınamaz."
              : "Devir iptal edilecek, bilet sahibinde kalacak."}
          </span>
          <Button
            variant={confirming === "approve" ? "primary" : "danger"}
            disabled={busy}
            onClick={() => onDecide(transfer, confirming).finally(() => setConfirming(null))}
          >
            {confirming === "approve" ? "Onayla ve yayınla" : "Reddet"}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setConfirming(null)}>
            Vazgeç
          </Button>
        </div>
      ) : (
        <div className="flagged__actions">
          <Button disabled={busy} onClick={() => setConfirming("approve")}>
            Onayla…
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setConfirming("reject")}>
            Reddet…
          </Button>
        </div>
      )}
    </li>
  );
}

/** The review card: flagged transfers, oldest first, each approved or rejected. */
export function FlaggedTransfers({ api, events = [], pollMs = 15000, explorer, enabled = true }) {
  const list = useFlaggedTransfers(api, pollMs, enabled);
  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);

  async function decide(transfer, action) {
    setBusy(transfer.id);
    setNotice(null);
    try {
      const done =
        action === "approve" ? await api.approveTransfer(transfer.id) : await api.rejectTransfer(transfer.id);
      setNotice(
        action === "approve"
          ? { tone: "success", title: "Devir onaylandı.", message: "İşlem yayınlandı; bilet alıcıya geçti.", txid: done.txid }
          : { tone: "success", title: "Devir reddedildi.", message: "Bilet sahibinde kaldı." },
      );
    } catch (error) {
      setNotice(decisionError(error, action));
    } finally {
      setBusy(null);
      await list.refresh();
    }
  }

  return (
    <div className="flagged">
      {notice && (
        <Notice tone={notice.tone} title={notice.title}>
          {notice.message}
          {notice.txid && (
            <>
              {" "}
              <TxLink txid={notice.txid} base={explorer} />
            </>
          )}
        </Notice>
      )}
      {list.status === "error" && (
        <Notice tone="danger" title="Bayraklı devirler alınamadı.">
          {failureNotice(list.error, "").message}{" "}
          <Button variant="secondary" onClick={list.refresh}>
            Tekrar dene
          </Button>
        </Notice>
      )}
      {list.status === "loading" && (
        <p className="panel__hint" role="status">
          Yükleniyor…
        </p>
      )}
      {list.status === "locked" && (
        <p className="panel__hint">Onay bekleyen devirleri görmek için organizatör anahtarını girin.</p>
      )}
      {list.status === "ready" && list.items.length === 0 && (
        <p className="panel__hint">Onay bekleyen devir yok.</p>
      )}
      {list.items.length > 0 && (
        <ul className="flagged__list" aria-label="Onay bekleyen devirler">
          {list.items.map((transfer) => (
            <TransferRow
              key={transfer.id}
              transfer={transfer}
              events={events}
              explorer={explorer}
              busy={busy !== null}
              onDecide={decide}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
