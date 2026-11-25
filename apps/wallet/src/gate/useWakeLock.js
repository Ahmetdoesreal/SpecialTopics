import { useEffect, useState } from "react";

/**
 * Keep the screen on while `active` (WALLET-06): a phone that dims or locks
 * while the guest walks to the gate in a dark hall hides the response QR. Uses
 * the Screen Wake Lock API where the browser has it; the lock is taken again
 * when the page becomes visible (browsers drop it when the tab is hidden).
 *
 * State: "unsupported" | "idle" | "on" | "denied" (battery saver, permission).
 */
export function useWakeLock(active, { wakeLock = globalThis.navigator?.wakeLock, doc = globalThis.document } = {}) {
  const [state, setState] = useState(wakeLock?.request ? "idle" : "unsupported");

  useEffect(() => {
    if (!active || !wakeLock?.request) return undefined;
    let sentinel = null;
    let stopped = false;

    async function acquire() {
      if (doc?.visibilityState && doc.visibilityState !== "visible") return;
      if (sentinel && !sentinel.released) return;
      try {
        const taken = await wakeLock.request("screen");
        if (stopped) {
          await taken.release?.();
          return;
        }
        sentinel = taken;
        setState("on");
      } catch {
        if (!stopped) setState("denied");
      }
    }

    const onVisibility = () => acquire();
    acquire();
    doc?.addEventListener?.("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      sentinel?.release?.()?.catch?.(() => {});
      setState("idle");
    };
  }, [active, wakeLock, doc]);

  return state;
}
