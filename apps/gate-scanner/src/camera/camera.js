// Camera access for the gate: one getUserMedia call, every failure mapped to a
// state the UI can explain. Kept free of React so it can be tested directly.

export const CAMERA_ERRORS = Object.freeze([
  "insecure", // page not served over HTTPS / localhost: browsers block the camera
  "unsupported", // no mediaDevices.getUserMedia in this browser
  "denied", // user or browser policy refused permission
  "no_camera", // no (rear) camera matches the constraints
  "in_use", // camera busy in another app or failed to start
  "ended", // stream stopped by the system (unplugged, revoked)
  "unknown",
]);

// Rear camera preferred (ideal, not exact) so laptops with one camera still work.
export const VIDEO_CONSTRAINTS = Object.freeze({
  facingMode: { ideal: "environment" },
  width: { ideal: 1280 },
  height: { ideal: 720 },
});

export function classifyCameraError(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "denied";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "no_camera";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "in_use";
    case "TypeError":
      return "unsupported";
    default:
      return "unknown";
  }
}

/**
 * Ask for the camera. Resolves to { status: "granted", stream } or
 * { status: "error", kind, error } — never rejects.
 */
export async function requestCamera({
  mediaDevices = globalThis.navigator?.mediaDevices,
  secureContext = globalThis.isSecureContext,
} = {}) {
  if (secureContext === false) return { status: "error", kind: "insecure", error: null };
  if (typeof mediaDevices?.getUserMedia !== "function") {
    return { status: "error", kind: "unsupported", error: null };
  }
  try {
    const stream = await mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS, audio: false });
    return { status: "granted", stream };
  } catch (error) {
    return { status: "error", kind: classifyCameraError(error), error };
  }
}

/** Current permission state ("granted" | "denied" | "prompt") or null if unknown. */
export async function queryCameraPermission(permissions = globalThis.navigator?.permissions) {
  if (typeof permissions?.query !== "function") return null;
  try {
    const status = await permissions.query({ name: "camera" });
    return status?.state ?? null;
  } catch {
    return null; // Firefox and older Safari do not know the "camera" permission name
  }
}

/** Stop every track so the camera light turns off. */
export function stopStream(stream) {
  for (const track of stream?.getTracks?.() ?? []) track.stop();
}
