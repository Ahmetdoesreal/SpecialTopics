import { Button, Notice, QrScanner } from "@campus-tickets/ui";
import { useCamera } from "./useCamera.js";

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

/**
 * Camera permission flow plus the shared QR scanner. The camera starts only on a
 * button press (a user gesture, required by iOS Safari) and stops on unmount.
 */
export function CameraGate({ onDecode, mediaDevices, secureContext, scannerProps }) {
  const camera = useCamera({ mediaDevices, secureContext });

  if (camera.status === "granted") {
    return (
      <div className="gate__camera">
        <QrScanner
          stream={camera.stream}
          label="Bilet tarayıcı kamera görüntüsü"
          onDecode={onDecode}
          {...scannerProps}
        />
        <Button variant="secondary" fullWidth onClick={camera.stop}>
          Kamerayı kapat
        </Button>
      </div>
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
