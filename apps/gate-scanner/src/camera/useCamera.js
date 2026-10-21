import { useCallback, useEffect, useRef, useState } from "react";
import { requestCamera, stopStream } from "./camera.js";

/**
 * Camera lifecycle: idle -> requesting -> granted | error. The stream is always
 * stopped on stop(), on a new start() and on unmount; a track ending on its own
 * (camera unplugged, permission revoked) moves to error "ended".
 */
export function useCamera({ mediaDevices, secureContext } = {}) {
  const [state, setState] = useState({ status: "idle" });
  const streamRef = useRef(null);
  const requestId = useRef(0);
  const options = useRef({ mediaDevices, secureContext });
  options.current = { mediaDevices, secureContext };

  const release = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks?.() ?? []) track.onended = null;
      stopStream(stream);
    }
  }, []);

  const start = useCallback(async () => {
    release();
    const id = ++requestId.current;
    setState({ status: "requesting" });
    const result = await requestCamera(options.current);
    if (id !== requestId.current) {
      // A newer start()/stop() or unmount happened meanwhile: drop this stream.
      if (result.status === "granted") stopStream(result.stream);
      return;
    }
    if (result.status !== "granted") {
      setState({ status: "error", kind: result.kind });
      return;
    }
    streamRef.current = result.stream;
    for (const track of result.stream.getTracks?.() ?? []) {
      track.onended = () => {
        if (streamRef.current !== result.stream) return;
        release();
        setState({ status: "error", kind: "ended" });
      };
    }
    setState({ status: "granted", stream: result.stream });
  }, [release]);

  const stop = useCallback(() => {
    requestId.current += 1;
    release();
    setState({ status: "idle" });
  }, [release]);

  useEffect(
    () => () => {
      requestId.current += 1;
      release();
    },
    [release],
  );

  return { ...state, start, stop };
}
