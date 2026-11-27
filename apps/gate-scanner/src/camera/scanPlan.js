// Faster and surer reads at the gate (GATE-03).
//
// The wallet's response QR is dense: about 560 bytes of JSON, a 93-module code
// (101 with its quiet zone). Measured with jsQR on lens-blurred frames, such a
// code decodes reliably from about 4 pixels per module (TARGET_PPM); at 2–3.5
// it decodes only now and then. GATE-02 read the whole frame scaled to 640 px
// wide: on a 720p or 1080p camera that is 1.6–2.4 pixels per module for a code
// filling half the frame, so it was hardly ever read.
//
// The gate now plans each read (`planRead`):
// - three reads out of FULL_EVERY look at the central square of the frame
//   (70% of the shorter side, where guests hold their phone), scaled to at most
//   CENTER_SIZES[level] px: a code filling half the frame gets 4 px/module
//   at a third of the pixels of a full-resolution frame;
// - every FULL_EVERY-th read looks at the whole frame with its shorter side
//   scaled to FULL_SHORT[level] px, so a code held off-center is read too;
// - frames of at most SMALL_FRAME pixels are always read whole, unscaled.
// A read is skipped when the camera has not produced a new frame.
//
// `createScanTuning` keeps a running average of read + decode time and steps to
// a cheaper level on a slow device (and back when there is room), so a cheap
// phone keeps scanning several times a second; cheaper levels need the code a
// little closer.
//
// What to read is a pure function of numbers, so it is tested for many camera
// sizes without a camera (tests/gate/scanSpeed.test.js).

export const DENSE_MODULES = 101; // the wallet's response code with its quiet zone
export const TARGET_PPM = 4;
export const ROI_FRACTION = 0.7; // side of the central square / shorter frame side
export const FULL_EVERY = 4;
export const SMALL_FRAME = 640 * 480;
export const CENTER_SIZES = Object.freeze([640, 600, 566]); // px, most detailed first
export const FULL_SHORT = Object.freeze([808, 720, 640]); // shorter side of a full read, px
export const START_LEVEL = 0;
export const SLOW_MS = 60; // average read + decode above this: one level cheaper
export const FAST_MS = 20; // below this: one level more detailed
const SMOOTHING = 0.25; // weight of the newest sample in the running average
const MIN_SAMPLES = 4; // samples before the first change, and between changes

/**
 * Which part of a `videoWidth` x `videoHeight` frame read number `read` looks
 * at, and at what size: source rectangle (sx, sy, sw, sh), output (dw, dh) and
 * `kind` ("center" or "full").
 */
export function planRead(videoWidth, videoHeight, read, level = START_LEVEL) {
  const at = Math.max(0, Math.min(CENTER_SIZES.length - 1, level));
  const short = Math.min(videoWidth, videoHeight);
  if (videoWidth * videoHeight <= SMALL_FRAME || read % FULL_EVERY === FULL_EVERY - 1) {
    const scale = videoWidth * videoHeight <= SMALL_FRAME ? 1 : Math.min(1, FULL_SHORT[at] / short);
    return {
      kind: "full",
      sx: 0,
      sy: 0,
      sw: videoWidth,
      sh: videoHeight,
      dw: Math.max(1, Math.round(videoWidth * scale)),
      dh: Math.max(1, Math.round(videoHeight * scale)),
    };
  }
  const side = Math.max(1, Math.round(short * ROI_FRACTION));
  const out = Math.min(side, CENTER_SIZES[at]);
  return {
    kind: "center",
    sx: Math.round((videoWidth - side) / 2),
    sy: Math.round((videoHeight - side) / 2),
    sw: side,
    sh: side,
    dw: out,
    dh: out,
  };
}

/** Pixels per module the densest code gets in `plan` when it spans `fraction` of the shorter side. */
export function modulePixels(videoWidth, videoHeight, plan, fraction) {
  return (Math.min(videoWidth, videoHeight) * fraction * (plan.dw / plan.sw)) / DENSE_MODULES;
}

/** The adaptive level: `record(ms)` after each read, `level` for the next one. */
export function createScanTuning({ start = START_LEVEL } = {}) {
  let level = start;
  let average = null;
  let sinceChange = 0;
  const changes = [];
  return {
    get level() {
      return level;
    },
    get averageMs() {
      return average;
    },
    changes,
    record(ms) {
      if (!Number.isFinite(ms) || ms < 0) return;
      average = average === null ? ms : average + SMOOTHING * (ms - average);
      sinceChange += 1;
      if (sinceChange < MIN_SAMPLES) return;
      const next =
        average > SLOW_MS
          ? Math.min(CENTER_SIZES.length - 1, level + 1)
          : average < FAST_MS
            ? Math.max(0, level - 1)
            : level;
      if (next !== level) {
        changes.push({ from: level, to: next, averageMs: Math.round(average) });
        level = next;
        sinceChange = 0;
        average = null; // judge the new size on its own reads
      }
    },
  };
}

/**
 * A `capture` + `decode` pair for QrScanner. `capture` draws the planned part
 * of the current video frame (null when there is no new frame); `decode` runs
 * the given decoder and records how long the read took.
 */
export function createGateScan({ decode, now = () => globalThis.performance.now(), tuning = createScanTuning() }) {
  let read = 0;
  let lastTime = null;
  let startedAt = null;
  // lastFrameAt (GATE-06): when the frame of the last successful read was captured.
  const stats = { reads: 0, skipped: 0, center: 0, full: 0, found: { center: 0, full: 0 }, lastFrameAt: null };
  let lastKind = null;

  function capture(video, canvas) {
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    // Same frame as last time (camera slower than the scan interval): nothing new to read.
    if (lastTime !== null && video.currentTime === lastTime) {
      stats.skipped += 1;
      return null;
    }
    lastTime = video.currentTime;
    const plan = planRead(video.videoWidth, video.videoHeight, read, tuning.level);
    read += 1;
    startedAt = now();
    if (canvas.width !== plan.dw) canvas.width = plan.dw;
    if (canvas.height !== plan.dh) canvas.height = plan.dh;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(video, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.dw, plan.dh);
    lastKind = plan.kind;
    stats[lastKind] += 1;
    return context.getImageData(0, 0, plan.dw, plan.dh);
  }

  function timedDecode(imageData) {
    if (!imageData) return null;
    const text = decode(imageData);
    if (text !== null && text !== undefined) stats.lastFrameAt = startedAt;
    if (startedAt !== null) {
      tuning.record(now() - startedAt);
      startedAt = null;
    }
    stats.reads += 1;
    if (text !== null && text !== undefined && lastKind) stats.found[lastKind] += 1;
    return text;
  }

  return { capture, decode: timedDecode, tuning, stats };
}
