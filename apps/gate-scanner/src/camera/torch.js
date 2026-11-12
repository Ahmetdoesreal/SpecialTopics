// Torch (flashlight) and focus control for the gate camera (GATE-02).
// Chrome on Android exposes `torch` in MediaStreamTrack capabilities; iOS
// Safari and desktop browsers do not, so every call here degrades to "not
// supported" instead of throwing.

export function videoTrack(stream) {
  const tracks = stream?.getVideoTracks?.() ?? stream?.getTracks?.() ?? [];
  return tracks.find((track) => !track.kind || track.kind === "video") ?? null;
}

function capabilities(track) {
  try {
    return track?.getCapabilities?.() ?? {};
  } catch {
    return {};
  }
}

export function torchSupported(track) {
  return capabilities(track).torch === true;
}

/** Turn the torch on or off. Resolves to the new state; rejects if the device refuses. */
export async function setTorch(track, on) {
  if (!torchSupported(track)) throw new Error("torch not supported");
  await track.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
  return Boolean(on);
}

/**
 * Ask for continuous autofocus and auto exposure where the camera offers them,
 * so a code held close in a dark hall still comes into focus. Returns the
 * settings applied (empty when the camera has none of them); never rejects.
 */
export async function improveFocus(track) {
  const caps = capabilities(track);
  const wanted = {};
  if (caps.focusMode?.includes?.("continuous")) wanted.focusMode = "continuous";
  if (caps.exposureMode?.includes?.("continuous"))
    wanted.exposureMode = "continuous";
  if (caps.whiteBalanceMode?.includes?.("continuous"))
    wanted.whiteBalanceMode = "continuous";
  if (
    Object.keys(wanted).length === 0 ||
    typeof track?.applyConstraints !== "function"
  )
    return {};
  try {
    await track.applyConstraints({ advanced: [wanted] });
    return wanted;
  } catch {
    return {};
  }
}
