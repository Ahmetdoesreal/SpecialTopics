import { Button, Notice, QrScanner } from "@campus-tickets/ui";
import { useMemo, useState } from "react";
import { createGateDecoder } from "./lowLight.js";
import { createGateScan } from "./scanPlan.js";
import { useCamera } from "./useCamera.js";
import { useTorch } from "./useTorch.js";

/** Reads per second at the gate: the center-square reads are cheap enough for 10/s (GATE-03). */
export const SCAN_INTERVAL_MS = 100;

export const CAMERA_MESSAGES = Object.freeze({
  insecure: {
    title: "Kamera yalnızca güvenli bağlantıda açılır.",
    body: "Sayfayı HTTPS üzerinden açın.",
  },
  unsupported: {
    title: "Bu tarayıcı kamerayı desteklemiyor.",
    body: "Güncel Chrome veya Safari ile açın.",
  },
  denied: {
    title: "Kamera izni verilmedi.",
    body: "Adres çubuğundaki kamera simgesinden veya tarayıcı ayarlarından bu siteye kamera izni verin, sonra tekrar deneyin.",
  },
  no_camera: {
    title: "Kamera bulunamadı.",
    body: "Cihazda kullanılabilir bir kamera olduğundan emin olun.",
  },
  in_use: {
    title: "Kamera başka bir uygulama tarafından kullanılıyor.",
    body: "Kamerayı kullanan uygulamayı kapatıp tekrar deneyin.",
  },
  ended: {
    title: "Kamera bağlantısı kesildi.",
    body: "Kamerayı yeniden açmak için tekrar deneyin.",
  },
  unknown: {
    title: "Kamera açılamadı.",
    body: "Tekrar deneyin. Sorun sürerse sayfayı yenileyin.",
  },
});

function LiveCamera({ stream, onDecode, onStop, paused, decode, scannerProps }) {
  const [light, setLight] = useState("ok");
  // Low-light retry inside, center-square reads and per-device sizing around it.
  const scan = useMemo(
    () => createGateScan({ decode: createGateDecoder({ decode, onLight: setLight }) }),
    [decode],
  );
  const torch = useTorch(stream);

  return (
    <div className="gate__camera">
      <div className="gate__viewfinder">
        <QrScanner
          stream={stream}
          label="Bilet tarayıcı kamera görüntüsü"
          // GATE-06: the capture time of the frame lets the gate time the whole check-in.
          onDecode={(text) => onDecode(text, { frameAt: scan.stats.lastFrameAt })}
          active={!paused}
          capture={scan.capture}
          decode={scan.decode}
          intervalMs={SCAN_INTERVAL_MS}
          {...scannerProps}
        />
        <span className="gate__scan-state" aria-live="polite">
          {paused ? "Tarama duraklatıldı" : "Taranıyor…"}
        </span>
      </div>
      {light === "dark" && (
        <Notice tone="info" title="Ortam karanlık.">
          {torch.supported
            ? "Feneri açın ya da QR'ı ışığa yaklaştırın."
            : "QR'ı ışığa yaklaştırın; misafirden telefon parlaklığını artırmasını isteyin."}
        </Notice>
      )}
      {torch.failed && (
        <Notice tone="warning" title="Fener açılamadı.">
          Cihaz feneri şu an kullanılamıyor.
        </Notice>
      )}
      <div className="gate__actions">
        {torch.supported && (
          <Button variant="secondary" aria-pressed={torch.on} onClick={torch.toggle}>
            {torch.on ? "Feneri kapat" : "Feneri aç"}
          </Button>
        )}
        <Button variant="secondary" onClick={onStop}>
          Kamerayı kapat
        </Button>
      </div>
    </div>
  );
}

/**
 * Camera permission flow plus the shared QR scanner. The camera starts only on a
 * button press (a user gesture, required by iOS Safari) and stops on unmount.
 * While it runs, frames go through the low-light decoder, the torch can be
 * switched where the device has one, and `paused` stops reading (GATE-02).
 */
export function CameraGate({
  onDecode,
  mediaDevices,
  secureContext,
  scannerProps,
  paused = false,
  decode,
}) {
  const camera = useCamera({ mediaDevices, secureContext });

  if (camera.status === "granted") {
    return (
      <LiveCamera
        stream={camera.stream}
        onDecode={onDecode}
        onStop={camera.stop}
        paused={paused}
        decode={decode}
        scannerProps={scannerProps}
      />
    );
  }

  const message = camera.status === "error" ? CAMERA_MESSAGES[camera.kind] : null;
  return (
    <div className="gate__camera">
      {camera.status === "requesting" && (
        <Notice tone="info" title="Kamera izni bekleniyor…">
          Tarayıcının sorduğu kamera iznini onaylayın.
        </Notice>
      )}
      {message && (
        <Notice tone="danger" title={message.title}>
          {message.body}
        </Notice>
      )}
      {camera.status === "idle" && <p className="gate__hint">Biletleri okutmak için kamerayı açın.</p>}
      <Button size="lg" fullWidth onClick={camera.start} disabled={camera.status === "requesting"}>
        {camera.status === "error" ? "Tekrar dene" : "Kamerayı aç"}
      </Button>
    </div>
  );
}
