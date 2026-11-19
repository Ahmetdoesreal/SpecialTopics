import { Button } from "@campus-tickets/ui";
import { useEffect, useRef } from "react";
import { REASON_TEXT, formatTime } from "./parseResponse.js";

/** How long each verdict stays up; rejections longer, the operator may need to talk. */
export const HOLD_MS = Object.freeze({ accepted: 2500, rejected: 5000, local: 3000, error: 4000, auth: 6000 });

const VIEW = {
  accepted: { tone: "accepted", icon: "✓", title: "Giriş onaylandı." },
  rejected: { tone: "rejected", icon: "✕", title: "Giriş reddedildi." },
  local: { tone: "warning", icon: "!", title: "Okunamadı." },
  error: { tone: "warning", icon: "!", title: "Doğrulanamadı." },
  auth: { tone: "warning", icon: "!", title: "Kapı anahtarı reddedildi." },
};

const AUTH_DETAIL = {
  401: "Kapı anahtarı eksik ya da geçersiz. Ayarlardan anahtarı girin.",
  403: "Anahtar bu kapıya ait değil. Kapı adını kontrol edin.",
};

export function resultDetail(result) {
  if (result.kind === "accepted") {
    const ticket = `Bilet ${result.ticketId.slice(0, 12)}…`;
    return result.firstCheckinAt ? `${ticket} Giriş saati: ${formatTime(result.firstCheckinAt)}.` : ticket;
  }
  if (result.kind === "error") return "Sunucuya ulaşılamadı. Tekrar okutun.";
  if (result.kind === "auth") return AUTH_DETAIL[result.status] ?? AUTH_DETAIL[401];
  const text = REASON_TEXT[result.reason] ?? result.reason;
  return result.reason === "already_used" && result.firstCheckinAt
    ? `${text} İlk giriş: ${formatTime(result.firstCheckinAt)}.`
    : text;
}

/**
 * Full-screen verdict, readable from a distance: colour, a large symbol and the
 * words all say the same thing. Closes itself after HOLD_MS or on "Devam".
 */
export function ResultScreen({ result, onDismiss, holdMs = HOLD_MS }) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const button = useRef(null);

  useEffect(() => {
    if (!result) return undefined;
    button.current?.focus();
    const timer = setTimeout(() => dismiss.current(), holdMs[result.kind] ?? 3000);
    return () => clearTimeout(timer);
  }, [result, holdMs]);

  if (!result) return null;
  const view = VIEW[result.kind];
  return (
    <div className={`gate-result gate-result--${view.tone}`} role="alert" data-kind={result.kind}>
      <div className="gate-result__icon" aria-hidden="true">
        {view.icon}
      </div>
      <p className="gate-result__title">{view.title}</p>
      <p className="gate-result__detail">{resultDetail(result)}</p>
      {result.offline && <p className="gate-result__mode">Çevrimdışı doğrulandı (cihazdaki liste)</p>}
      <Button ref={button} variant="secondary" size="lg" onClick={() => dismiss.current()}>
        Devam
      </Button>
    </div>
  );
}
