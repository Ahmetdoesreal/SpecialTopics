import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { improveFocus, setTorch, torchSupported, videoTrack } from "./torch.js";

const OFF = Object.freeze({ on: false, failed: false });

/**
 * Torch state for the current stream: { supported, on, failed, toggle }.
 * A new stream starts with the torch off; continuous focus/exposure is
 * requested once per stream.
 */
export function useTorch(stream) {
  // Keyed on the stream: some browsers hand out new track wrappers per getTracks() call.
  const track = useMemo(() => videoTrack(stream), [stream]);
  const [state, setState] = useState(OFF);
  const trackRef = useRef(track);
  trackRef.current = track;

  useEffect(() => {
    setState(OFF);
    if (track) improveFocus(track);
  }, [track]);

  const toggle = useCallback(async () => {
    const current = trackRef.current;
    const next = !state.on;
    try {
      await setTorch(current, next);
      if (trackRef.current === current) setState({ on: next, failed: false });
    } catch {
      if (trackRef.current === current) setState({ on: false, failed: true });
    }
  }, [state.on]);

  return { supported: torchSupported(track), ...state, toggle };
}
