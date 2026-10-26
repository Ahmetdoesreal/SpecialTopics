import { useCallback, useEffect, useRef, useState } from "react";

export const CAMERA_TEXT = {
  insecure: "Kamera yalnızca güvenli bağlantıda (HTTPS) açılır.",
  unsupported: "Bu tarayıcı kamerayı desteklemiyor.",
  denied: "Kamera izni verilmedi. Tarayıcı ayarlarından izin verip tekrar deneyin.",
  no_camera: "Bu cihazda kamera bulunamadı.",
  failed: "Kamera açılamadı.",
};

function classify(error) {
  if (error?.name === "NotAllowedError" || error?.name === "SecurityError") return "denied";
  if (error?.name === "NotFoundError" || error?.name === "OverconstrainedError") return "no_camera";
  return "failed";
}

/** Camera for scanning the buyer's key QR; stopped on stop() and on unmount. */
export function useCameraStream({
  mediaDevices = globalThis.navigator?.mediaDevices,
  secureContext = globalThis.isSecureContext,
} = {}) {
  const [state, setState] = useState({ status: "idle", stream: null, error: null });
  const streamRef = useRef(null);

  const stop = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setState({ status: "idle", stream: null, error: null });
  }, []);

  const start = useCallback(async () => {
    if (!secureContext) return setState({ status: "error", stream: null, error: "insecure" });
    if (!mediaDevices?.getUserMedia) return setState({ status: "error", stream: null, error: "unsupported" });
    setState({ status: "starting", stream: null, error: null });
    try {
      const stream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      streamRef.current = stream;
      setState({ status: "active", stream, error: null });
    } catch (error) {
      setState({ status: "error", stream: null, error: classify(error) });
    }
    return undefined;
  }, [mediaDevices, secureContext]);

  useEffect(() => () => streamRef.current?.getTracks().forEach((track) => track.stop()), []);

  return { ...state, start, stop };
}
