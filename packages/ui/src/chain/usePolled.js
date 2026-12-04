import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Runs `load()` now and every `intervalMs` while mounted (MODEL-16): the network
 * bar, the block strip and a ticket's proof all follow the chain this way. Keeps
 * the last good value when a later read fails, and gives that error next to it.
 * `intervalMs` 0 or less loads once. `refresh()` loads again at once.
 */
export function usePolled(load, intervalMs, deps = []) {
  const [state, setState] = useState({ data: undefined, error: null, loading: true });
  const loadRef = useRef(load);
  loadRef.current = load;
  const runRef = useRef(0);

  const refresh = useCallback(async () => {
    const run = ++runRef.current;
    try {
      const data = await loadRef.current();
      if (run === runRef.current) setState({ data, error: null, loading: false });
    } catch (error) {
      if (run === runRef.current) setState((prev) => ({ data: prev.data, error, loading: false }));
    }
  }, []);

  useEffect(() => {
    refresh();
    if (!(intervalMs > 0)) return () => runRef.current++;
    const timer = setInterval(refresh, intervalMs);
    return () => {
      clearInterval(timer);
      runRef.current++;
    };
  }, [intervalMs, refresh, ...deps]);

  return { ...state, refresh };
}
