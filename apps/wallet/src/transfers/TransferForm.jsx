import { Button, Card, Notice, QrCode, QrScanner, TextField } from "@campus-tickets/ui";
import { useEffect, useState } from "react";
import { ApiError, NetworkError } from "../api/walletApi.js";
import { CAMERA_TEXT, useCameraStream } from "../gate/useCameraStream.js";
import { shortTicketId } from "../tickets/TicketList.jsx";
import {
  MAX_TRANSFERS,
  RULE_TEXT,
  checkTransferForm,
  formatMoney,
  normalizeKey,
  serverErrors,
  transfersLeft,
} from "./transferRules.js";
import { transferShareText } from "./incoming.js";
import { PsbtCheckError } from "./transferPsbt.js";

const shortKey = (key) => `${key.slice(0, 6)}…${key.slice(-4)}`;

function KeyScanner({ cameraProps, onKey, onClose }) {
  const { mediaDevices, secureContext, scannerProps } = cameraProps;
  const camera = useCameraStream({ mediaDevices, secureContext });
  const { start } = camera;
  useEffect(() => {
    start();
  }, [start]);
  return (
    <div className="wallet__scan">
      {camera.status === "active" && (
        <QrScanner
          stream={camera.stream}
          onDecode={(text) => {
            camera.stop();
            onKey(normalizeKey(text));
          }}
          label="Alıcı anahtarı QR tarayıcı"
          className="wallet__scanner"
          {...scannerProps}
        />
      )}
      {camera.status === "error" && (
        <Notice tone="warning" title="Kamera kullanılamıyor.">
          {CAMERA_TEXT[camera.error]} Anahtarı elle yapıştırabilirsiniz.
        </Notice>
      )}
      <Button
        variant="secondary"
        onClick={() => {
          camera.stop();
          onClose();
        }}
      >
        Taramayı kapat
      </Button>
    </div>
  );
}

export const FLAG_TEXT = {
  rapid_resale: "Bilet kısa süre önce el değiştirdi.",
  bounce_back: "Alıcı bu bileti daha önce tutmuştu.",
  bulk_buyer: "Alıcının bu etkinlikte zaten çok sayıda bileti var.",
};

export const SIGN_ERROR_TEXT = {
  invalid_psbt: "Sunucudan gelen işlem okunamadı.",
  ticket_input_missing: "İşlem bu bileti harcamıyor.",
  not_my_ticket: "İşlemdeki bilet bu cüzdanın anahtarına ait değil.",
  wrong_new_holder: "İşlem bileti girdiğiniz alıcıya göndermiyor.",
  wrong_ticket_value: "İşlemdeki bilet tutarı beklenen değil.",
  wrong_txid: "İşlem, devir isteğinin adını verdiği işlem değil.",
  already_signed: "İşlem zaten imzalanmış.",
  signing_failed: "İmza doğrulanamadı.",
};

function TransferFacts({ request }) {
  return (
    <dl className="wallet__facts">
        <dt>Alıcı</dt>
        <dd>
          <code>{shortKey(request.to_pubkey)}</code>
        </dd>
        <dt>Fiyat</dt>
        <dd>{request.price === 0 ? "Hediye" : formatMoney(request.price, request.currency)}</dd>
        <dt>Devir</dt>
        <dd>
          {request.transfer_number}. devir (en çok {MAX_TRANSFERS})
        </dd>
      {request.status === "completed" && request.txid && (
        <>
          <dt>İşlem</dt>
          <dd>
            <code>{shortKey(request.txid)}</code>
          </dd>
        </>
      )}
    </dl>
  );
}

/** The code the buyer follows the transfer with (WALLET-12): text to send and a QR to scan. */
function ShareCode({ request }) {
  return (
    <div className="wallet__share">
      <p className="wallet__hint">
        Alıcı devri kendi cüzdanında &ldquo;Bilet al&rdquo; bölümünden bu kodla izleyebilir:
      </p>
      <p>
        <code className="wallet__share-code">{request.id}</code>
      </p>
      <QrCode value={transferShareText(request.id)} label="Devir kodu QR" size={176} />
    </div>
  );
}

function submitErrorText(error) {
  if (error instanceof NetworkError) return "Sunucuya ulaşılamadı. Bağlantınızı kontrol edip tekrar deneyin.";
  if (error instanceof ApiError) {
    const code = error.problem?.code;
    if (code === "invalid_psbt") return "Sunucu imzalı işlemi kabul etmedi.";
    if (code === "ticket_changed") return "Bilet bu arada başka bir işlemle taşındı.";
    if (code === "rule_violation") return "Devir artık kurallara uymuyor (bilet kullanılmış ya da hak dolmuş olabilir).";
    if (code === "transfer_not_pending") return "Bu devir isteği artık beklemede değil.";
    if (error.status === 502) return "Zincir işlemi şu an yapılamadı. Biraz sonra tekrar deneyin.";
  }
  return "İmzalı işlem gönderilemedi.";
}

/** After the request: sign the PSBT and hand it in, then show what happened. */
function TransferOutcome({ request, outcome, busy, onRetry, onClose }) {
  let body;
  if (busy) {
    body = (
      <p className="wallet__hint" role="status">
        İşlem denetleniyor ve imzalanıyor…
      </p>
    );
  } else if (outcome?.kind === "completed") {
    body = (
      <Notice tone="success" title="Bilet devredildi.">
        Kulüp işlemi ortak imzayla yayınladı. Bilet artık alıcının cüzdanında.
      </Notice>
    );
  } else if (outcome?.kind === "flagged") {
    body = (
      <Notice tone="warning" title="Organizatör onayı bekleniyor.">
        İmzanız alındı; bu devir olağandışı göründüğü için bir organizatör inceleyecek. Onaylanana
        kadar bilet sizde kalır.
        <ul className="wallet__flags">
          {(outcome.request.flags ?? []).map((f) => (
            <li key={f.code} data-flag={f.code}>
              {FLAG_TEXT[f.code] ?? f.message}
            </li>
          ))}
        </ul>
      </Notice>
    );
  } else if (outcome?.kind === "refused") {
    body = (
      <Notice tone="danger" title="İşlem imzalanmadı.">
        {SIGN_ERROR_TEXT[outcome.code] ?? "İşlem anlaşmayla uyuşmuyor."} Bilet sizde kalır; isteği
        organizatöre bildirin.
      </Notice>
    );
  } else if (outcome?.kind === "error") {
    body = (
      <Notice tone="danger" title="Devir tamamlanamadı.">
        {outcome.text}
      </Notice>
    );
  } else {
    body = (
      <Notice tone="success" title="İstek alındı, beklemede.">
        Bilet, alıcının onayı ve zincirdeki işlem tamamlanınca devredilir. O zamana kadar bilet
        sizde kalır.
      </Notice>
    );
  }
  const title =
    outcome?.kind === "completed" ? "Devir tamamlandı" : outcome?.kind === "flagged" ? "Devir incelemede" : "Devir isteği gönderildi";
  return (
    <Card title={title}>
      {body}
      <TransferFacts request={outcome?.request ?? request} />
      {outcome?.kind !== "refused" && <ShareCode request={outcome?.request ?? request} />}
      {outcome?.kind === "error" && outcome.retry && (
        <Button fullWidth onClick={onRetry} disabled={busy}>
          Tekrar dene
        </Button>
      )}
      <Button variant={outcome?.kind === "error" ? "secondary" : "primary"} fullWidth onClick={onClose} disabled={busy}>
        Biletlerime dön
      </Button>
    </Card>
  );
}

/**
 * Offer one ticket to another wallet: the buyer's key (scanned from their
 * wallet's key QR or pasted) and the agreed price, checked against the resale
 * rules before POST /tickets/{id}/transfers.
 */
export function TransferForm({ ticket, api, signTransfer, onClose, onRequested, onCompleted, cameraProps = {} }) {
  const { event } = ticket;
  const [keyText, setKeyText] = useState("");
  const [priceText, setPriceText] = useState("");
  const [touched, setTouched] = useState({});
  const [scanning, setScanning] = useState(false);
  const [sending, setSending] = useState(false);
  const [server, setServer] = useState(null); // { field: text }
  const [sent, setSent] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const [finishing, setFinishing] = useState(false);
  const [signed, setSigned] = useState(null); // kept for a retry after a network error

  async function finish(request, alreadySigned = signed) {
    setFinishing(true);
    setOutcome(null);
    try {
      let psbt = alreadySigned;
      if (!psbt) {
        try {
          psbt = await signTransfer(request, ticket);
        } catch (error) {
          setOutcome({
            kind: error instanceof PsbtCheckError ? "refused" : "error",
            code: error.code,
            text: "İşlem imzalanamadı.",
          });
          return;
        }
        setSigned(psbt);
      }
      try {
        const result = await api.submitTransferPsbt(request.id, psbt);
        setOutcome({ kind: result.status === "flagged" ? "flagged" : "completed", request: result });
        if (result.status === "completed") onCompleted?.(result);
      } catch (error) {
        const retry = error instanceof NetworkError || error?.status === 502;
        setOutcome({ kind: "error", text: submitErrorText(error), retry });
      }
    } finally {
      setFinishing(false);
    }
  }

  if (sent) {
    return (
      <TransferOutcome
        request={sent}
        outcome={outcome}
        busy={finishing}
        onRetry={() => finish(sent)}
        onClose={onClose}
      />
    );
  }

  const check = checkTransferForm({ keyText, priceText }, ticket, event);
  const fieldError = (field) => {
    if (server?.[field]) return server[field];
    return touched[field] && check.errors[field] ? RULE_TEXT[check.errors[field]] : undefined;
  };
  const left = transfersLeft(ticket, event);
  const currency = event?.currency ?? "TRY";

  async function submit(e) {
    e.preventDefault();
    setTouched({ to_pubkey: true, price: true });
    if (!check.ok) return;
    setSending(true);
    setServer(null);
    try {
      const request = await api.requestTransfer(ticket.id, check.body);
      setSent(request);
      onRequested?.(request);
      if (request.psbt && signTransfer) finish(request, null);
    } catch (error) {
      setServer(
        error instanceof NetworkError
          ? { "": "Sunucuya ulaşılamadı. Bağlantınızı kontrol edip tekrar deneyin." }
          : (serverErrors(error) ?? { "": "İstek gönderilemedi." }),
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <Card title={`Bileti devret · ${event?.name ?? ticket.event_id}`}>
      <p className="wallet__hint">
        Bilet <code>{shortTicketId(ticket.id)}</code> · kalan devir hakkı {left}/
        {event?.max_transfers ?? MAX_TRANSFERS}
      </p>
      <form onSubmit={submit} noValidate>
        <TextField
          id="transfer-key"
          label="Alıcının cüzdan anahtarı"
          hint="Alıcının cüzdanındaki “Bilet anahtarı” QR'ını okutun veya anahtarı yapıştırın."
          value={keyText}
          error={fieldError("to_pubkey")}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setKeyText(e.target.value);
            setServer(null);
          }}
          onBlur={() => setTouched((t) => ({ ...t, to_pubkey: true }))}
        />
        {scanning ? (
          <KeyScanner
            cameraProps={cameraProps}
            onKey={(key) => {
              setKeyText(key);
              setTouched((t) => ({ ...t, to_pubkey: true }));
              setScanning(false);
            }}
            onClose={() => setScanning(false)}
          />
        ) : (
          <Button variant="secondary" fullWidth onClick={() => setScanning(true)}>
            Alıcının QR&apos;ını okut
          </Button>
        )}
        <TextField
          id="transfer-price"
          label={`Fiyat (${currency})`}
          hint={
            event
              ? `En çok ${formatMoney(event.resale_cap, currency)}. Hediye için 0 yazın.`
              : "Hediye için 0 yazın."
          }
          inputMode="decimal"
          value={priceText}
          error={fieldError("price")}
          onChange={(e) => {
            setPriceText(e.target.value);
            setServer(null);
          }}
          onBlur={() => setTouched((t) => ({ ...t, price: true }))}
        />
        <p className="wallet__hint">
          Ödeme sistem dışında yapılır (nakit, havale). Biletin sahibi değişince ödeme geri
          alınamaz; parayı almadan devretmeyin.
        </p>
        {server?.[""] && (
          <Notice tone="danger" title="Devir isteği reddedildi.">
            {server[""]}
          </Notice>
        )}
        <div className="wallet__actions">
          <Button variant="secondary" onClick={onClose}>
            Vazgeç
          </Button>
          <Button type="submit" disabled={sending}>
            {sending ? "Gönderiliyor…" : "Devir isteği gönder"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
