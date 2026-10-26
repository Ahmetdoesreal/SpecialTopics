import { Button, Card, Notice, QrScanner, TextField } from "@campus-tickets/ui";
import { useEffect, useState } from "react";
import { NetworkError } from "../api/walletApi.js";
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

function RequestSent({ request, onClose }) {
  return (
    <Card title="Devir isteği gönderildi">
      <Notice tone="success" title="İstek alındı, beklemede.">
        Bilet, alıcının onayı ve zincirdeki işlem tamamlanınca devredilir. O zamana kadar bilet
        sizde kalır.
      </Notice>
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
      </dl>
      <Button fullWidth onClick={onClose}>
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
export function TransferForm({ ticket, api, onClose, onRequested, cameraProps = {} }) {
  const { event } = ticket;
  const [keyText, setKeyText] = useState("");
  const [priceText, setPriceText] = useState("");
  const [touched, setTouched] = useState({});
  const [scanning, setScanning] = useState(false);
  const [sending, setSending] = useState(false);
  const [server, setServer] = useState(null); // { field: text }
  const [sent, setSent] = useState(null);

  if (sent) return <RequestSent request={sent} onClose={onClose} />;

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
