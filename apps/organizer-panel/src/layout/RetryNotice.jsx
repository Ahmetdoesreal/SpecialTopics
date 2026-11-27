import { Button, Notice } from "@campus-tickets/ui";
import { useEffect, useRef, useState } from "react";

/**
 * A failure the organizer can try again (PANEL-06): the reason, a "try again"
 * button and, with `autoRetryMs`, a countdown after which it tries by itself
 * (the API's Retry-After). "Şimdi dene" skips the wait; "Bekleme" stops the
 * countdown and leaves the button.
 */
export function RetryNotice({
  title,
  children,
  onRetry,
  retryLabel = "Tekrar dene",
  busy = false,
  autoRetryMs = null,
  tone = "warning",
}) {
  const [left, setLeft] = useState(() => (autoRetryMs ? Math.ceil(autoRetryMs / 1000) : null));
  const retry = useRef(onRetry);
  retry.current = onRetry;

  useEffect(() => {
    setLeft(autoRetryMs ? Math.ceil(autoRetryMs / 1000) : null);
  }, [autoRetryMs]);

  useEffect(() => {
    if (left === null || busy) return undefined;
    if (left <= 0) {
      setLeft(null);
      retry.current?.();
      return undefined;
    }
    const timer = setTimeout(() => setLeft((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [left, busy]);

  // The countdown sits outside the notice: an alert region would read every tick aloud.
  return (
    <div className="panel__retry">
      <Notice tone={tone} title={title}>
        {children}
        {autoRetryMs ? ` ${Math.ceil(autoRetryMs / 1000)} sn sonra kendiliğinden yeniden denenecek.` : null}
      </Notice>
      <div className="panel__retry-actions">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            setLeft(null);
            onRetry?.();
          }}
        >
          {busy ? "Deneniyor…" : left !== null ? `Şimdi dene (${left} sn)` : retryLabel}
        </Button>
        {left !== null && !busy && (
          <Button variant="secondary" onClick={() => setLeft(null)}>
            Bekleme
          </Button>
        )}
      </div>
    </div>
  );
}
