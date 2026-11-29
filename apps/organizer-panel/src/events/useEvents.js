import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Events from GET /events. While any event is minting the list is polled every
 * `pollMs`, so badges move from "minting" to "minted" without a manual refresh.
 */
export function useEvents(api, { pollMs = 1000 } = {}) {
  const [state, setState] = useState({ status: "loading", events: [], error: null, loadedAt: null });
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const events = await api.listEvents();
      if (id === request.current) setState({ status: "ready", events, error: null, loadedAt: Date.now() });
    } catch (error) {
      if (id === request.current) setState((previous) => ({ ...previous, status: "error", error }));
    }
  }, [api]);

  useEffect(() => {
    refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh]);

  const minting = state.events.some((event) => event.status === "minting");
  useEffect(() => {
    if (!minting) return undefined;
    const timer = setInterval(refresh, pollMs);
    return () => clearInterval(timer);
  }, [minting, pollMs, refresh]);

  return { ...state, refresh };
}
