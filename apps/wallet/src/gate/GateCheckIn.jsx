import { Button, Card, Notice, QrCode, QrScanner, encodeCompactResponse, qrMatrix } from "@campus-tickets/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { readChallenge } from "./gateMessage.js";
import { CAMERA_TEXT, useCameraStream } from "./useCameraStream.js";
import { useFittedQrSize } from "./qrFit.js";
import { useWakeLock } from "./useWakeLock.js";

// WALLET-06: the response code is 93 modules plus a 4-module quiet zone on each
// side (101). It is drawn as large as the panel allows, at most RESPONSE_QR_SIZE,
// with a whole number of device pixels per module (gate/qrFit.js); 404 px is
// exactly 4 px per module, the size used before the panel is measured.
export const RESPONSE_QR_SIZE = 404;
const QR_MARGIN = 4;
export const COUNTDOWN_SOON_S = 10;

const SCAN_NOTICES = {
  not_challenge: "Bu bir kapı QR'ı değil. Kapı ekranındaki QR'ı okutun.",
  not_json: "Bu bir kapı QR'ı değil. Kapı ekranındaki QR'ı okutun.",
  other_event: "Bu QR başka bir etkinliğin kapısına ait.",
  sign_failed: "Bilet imzalanamadı. Cüzdanı yeniden açıp tekrar deneyin.",
  // WALLET-08: version and time rules of gate message format v1.
  unsupported_version:
    "Bu kapı QR'ı cüzdanın tanımadığı yeni bir sürümde. Cüzdanı güncelleyin ya da görevliye haber verin.",
  invalid_window: "Bu kapı QR'ının geçerlilik süresi kurala uymuyor (en çok 120 sn). Görevliye haber verin.",
  challenge_expired: "Kapı QR'ının süresi dolmuş. Kapıdaki yeni QR'ı okutun.",
  clock_skew: "Telefonunuzun saati yanlış görünüyor. Saati otomatik ayarlayıp tekrar okutun.",
};
const NOTICE_TITLES = {
  challenge_expired: "Süresi dolmuş QR.",
  clock_skew: "Saat uyuşmuyor.",
  unsupported_version: "Desteklenmeyen sürüm.",
};
const DANGER = new Set(["sign_failed", "unsupported_version", "invalid_window"]);

function useSecondsLeft(expiresAt, now) {
  const [left, setLeft] = useState(() => Math.max(0, expiresAt - Math.floor(now() / 1000)));
  useEffect(() => {
    const tick = () => setLeft(Math.max(0, expiresAt - Math.floor(now() / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [expiresAt, now]);
  return left;
}

export function ResponseQr({ response, now, onDone, onRescan, wakeLock }) {
  const secondsLeft = useSecondsLeft(response.expires_at, now);
  // `wakeLock` (tests): a stand-in for navigator.wakeLock.
  const screenLock = useWakeLock(secondsLeft > 0, wakeLock === undefined ? undefined : { wakeLock });
  // GATE-06: the QR carries the compact answer (57 modules instead of 93); the
  // gate rebuilds the full one from its own challenge. data-payload keeps the full
  // signed answer for tests and support.
  const payload = JSON.stringify(response);
  const qrText = useMemo(() => encodeCompactResponse(response), [response]);
  const extent = useMemo(() => qrMatrix(qrText).length + 2 * QR_MARGIN, [qrText]);
  const panel = useRef(null);
  const size = useFittedQrSize(panel, extent, { fallback: RESPONSE_QR_SIZE, max: RESPONSE_QR_SIZE });
  return (
    <div className="wallet__response" data-payload={payload} data-qr={qrText}>
      {secondsLeft > 0 ? (
        <>
          <p className="wallet__hint">Bu QR&apos;ı kapıdaki görevliye gösterin.</p>
          <div className="wallet__qr wallet__qr--gate" ref={panel}>
            <QrCode value={qrText} label="Giriş yanıtı QR kodu" size={size} margin={QR_MARGIN} />
          </div>
          <p
            className={`wallet__countdown${secondsLeft <= COUNTDOWN_SOON_S ? " wallet__countdown--soon" : ""}`}
            aria-live="off"
          >
            Kalan süre: {secondsLeft} sn
          </p>
          <p className="wallet__hint">
            Karanlıkta ekran parlaklığını artırın; kapı kamerası parlak QR&apos;ı daha hızlı okur.
            {screenLock === "on" ? " Ekran bu sırada kapanmaz." : ""}
          </p>
        </>
      ) : (
        <Notice tone="warning" title="Kapı QR'ının süresi doldu.">
          Kapıdaki yeni QR&apos;ı okutun.
        </Notice>
      )}
      <div className="wallet__actions">
        <Button variant="secondary" onClick={onRescan}>
          Yeniden okut
        </Button>
        <Button onClick={onDone}>Tamam</Button>
      </div>
    </div>
  );
}

/**
 * Check-in at the gate for one ticket: scan the gate's challenge QR, sign it
 * with the holder key (`sign(challenge, ticket)`), show the signed response QR.
 */
export function GateCheckIn({ ticket, sign, onClose, cameraProps = {}, now = Date.now }) {
  const { mediaDevices, secureContext, scannerProps, wakeLock } = cameraProps;
  const camera = useCameraStream({ mediaDevices, secureContext });
  const [response, setResponse] = useState(null);
  const [notice, setNotice] = useState(null);
  const busy = useRef(false);
  const { start, stop } = camera;

  useEffect(() => {
    if (!response) start();
  }, [response, start]);

  async function handleDecode(text) {
    if (busy.current) return;
    const parsed = readChallenge(text, Math.floor(now() / 1000));
    if (!parsed.ok) {
      // A challenge for another event says so even when it is also expired.
      if (parsed.challenge && parsed.challenge.event_id !== ticket.event_id) return setNotice("other_event");
      return setNotice(parsed.reason);
    }
    if (parsed.challenge.event_id !== ticket.event_id) return setNotice("other_event");
    busy.current = true;
    try {
      const signed = await sign(parsed.challenge, ticket);
      stop();
      setNotice(null);
      setResponse(signed);
    } catch (error) {
      setNotice(SCAN_NOTICES[error?.reason] ? error.reason : "sign_failed");
    } finally {
      busy.current = false;
    }
    return undefined;
  }

  const title = ticket.event?.name ?? ticket.event_id;
  return (
    <Card title={`Kapıda giriş · ${title}`}>
      {response ? (
        <ResponseQr
          response={response}
          now={now}
          wakeLock={wakeLock}
          onDone={onClose}
          onRescan={() => {
            setResponse(null);
          }}
        />
      ) : (
        <>
          <p className="wallet__hint">Kapı ekranındaki QR kodunu okutun.</p>
          {camera.status === "error" && (
            <Notice tone="danger" title="Kamera kullanılamıyor.">
              {CAMERA_TEXT[camera.error]}
            </Notice>
          )}
          {camera.status === "starting" && (
            <p className="wallet__hint" role="status">
              Kamera açılıyor…
            </p>
          )}
          {camera.stream && (
            <QrScanner
              stream={camera.stream}
              onDecode={handleDecode}
              label="Kapı QR kodu tarayıcı"
              className="wallet__scanner"
              {...scannerProps}
            />
          )}
          {notice && (
            <Notice tone={DANGER.has(notice) ? "danger" : "warning"} title={NOTICE_TITLES[notice] ?? "Okunamadı."}>
              {SCAN_NOTICES[notice]}
            </Notice>
          )}
          <div className="wallet__actions">
            {camera.status === "error" && (
              <Button variant="secondary" onClick={start}>
                Tekrar dene
              </Button>
            )}
            <Button variant="secondary" onClick={onClose}>
              Vazgeç
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}
