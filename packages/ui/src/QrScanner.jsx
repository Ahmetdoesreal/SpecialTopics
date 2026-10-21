import jsQR from "jsqr";
import { useEffect, useRef } from "react";

const MAX_FRAME_WIDTH = 640; // downscale large camera frames: faster decode at the gate

/**
 * Decode a QR code from RGBA ImageData. Returns the text, or null if none found.
 * Our codes are always dark-on-light, so inverted decoding is off by default (2x faster).
 */
export function decodeImageData(imageData, { inversionAttempts = "dontInvert" } = {}) {
  if (!imageData || !imageData.width || !imageData.height) return null;
  const result = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts });
  return result ? result.data : null;
}

/** Grab the current video frame as ImageData, or null if no frame is available yet. */
export function captureFrame(video, canvas) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(1, MAX_FRAME_WIDTH / video.videoWidth);
  const width = Math.round(video.videoWidth * scale);
  const height = Math.round(video.videoHeight * scale);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(video, 0, 0, width, height);
  return context.getImageData(0, 0, width, height);
}

/**
 * Shows a camera stream and reports decoded QR texts. Camera access and
 * permission handling belong to the app (GATE-01); this only consumes ``stream``.
 * The same text is not reported again within ``cooldownMs``.
 */
export function QrScanner({
  stream,
  onDecode,
  onError,
  label,
  active = true,
  intervalMs = 150,
  cooldownMs = 2000,
  capture = captureFrame,
  decode = decodeImageData,
  className,
}) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const lastRef = useRef({ text: null, at: -Infinity });
  const handlers = useRef({ onDecode, onError });
  handlers.current = { onDecode, onError };

  if (!label) {
    throw new Error("QrScanner: label is required for screen readers");
  }

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    video.srcObject = stream ?? null;
    if (stream) {
      const playing = video.play?.();
      playing?.catch?.((error) => handlers.current.onError?.(error));
    }
    return () => {
      video.srcObject = null;
    };
  }, [stream]);

  useEffect(() => {
    if (!active || !stream) return undefined;
    const timer = setInterval(() => {
      try {
        canvasRef.current ??= document.createElement("canvas");
        const text = decode(capture(videoRef.current, canvasRef.current));
        if (text === null || text === undefined) return;
        const now = Date.now();
        const last = lastRef.current;
        if (text === last.text && now - last.at < cooldownMs) return;
        lastRef.current = { text, at: now };
        handlers.current.onDecode?.(text);
      } catch (error) {
        handlers.current.onError?.(error);
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [active, stream, intervalMs, cooldownMs, capture, decode]);

  const classes = ["ct-scanner", className].filter(Boolean).join(" ");
  return (
    <div className={classes} data-active={active ? "true" : "false"}>
      <video ref={videoRef} aria-label={label} muted playsInline autoPlay />
    </div>
  );
}
