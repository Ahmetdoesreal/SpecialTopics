import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Current gate challenge: fetched on start, refreshed when it expires and on
 * demand (after every verification, so each entry gets a fresh nonce).
 */
export function useChallenge(api, { eventId, gateId }, { now = () => Date.now(), tickMs = 1000 } = {}) {
  const [state, setState] = useState({ status: "loading", challenge: null, error: null });
  const [, setTick] = useState(0);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    setState((current) => ({ ...current, status: "loading", error: null }));
    try {
      const challenge = await api.createChallenge({ eventId, gateId });
      if (id === requestId.current) setState({ status: "ready", challenge, error: null });
    } catch (error) {
      if (id === requestId.current) setState({ status: "error", challenge: null, error });
    }
  }, [api, eventId, gateId]);

  useEffect(() => {
    refresh();
    return () => {
      requestId.current += 1; // drop answers that arrive after unmount
    };
  }, [refresh]);

  const expiresAt = state.challenge?.expires_at;
  useEffect(() => {
    if (state.status !== "ready" || expiresAt === undefined) return undefined;
    const timer = setInterval(() => {
      setTick((n) => n + 1);
      if (now() / 1000 >= expiresAt) refresh();
    }, tickMs);
    return () => clearInterval(timer);
  }, [state.status, expiresAt, now, tickMs, refresh]);

  const secondsLeft =
    expiresAt === undefined ? 0 : Math.max(0, Math.ceil(expiresAt - now() / 1000));
  return { ...state, secondsLeft, refresh };
}
