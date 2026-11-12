// Low-light decoding for the gate (GATE-02). Concert doors are often dark: a
// frame that does not decode as-is is checked for brightness and contrast and,
// if it is dim or flat, decoded again after a grayscale contrast stretch.
// Pure functions over ImageData-like {data, width, height} so they can be tested
// without a camera.
import { decodeImageData } from "@campus-tickets/ui";

export const DARK_MEAN = 70; // mean luma below this: the scene is dark
export const LOW_CONTRAST = 90; // p2..p98 luma range below this: washed-out or dim
export const DARK_FRAMES = 4; // consecutive dark failed frames before suggesting the torch

function luma(data, i) {
  // Rec. 601 weights in integer math (77 + 150 + 29 = 256).
  return (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
}

/** Mean luma and the 2nd/98th percentile luma of a frame (sampled every `step` pixels). */
export function frameStats(imageData, { step = 2 } = {}) {
  const { data, width, height } = imageData ?? {};
  if (!data || !width || !height) return null;
  const histogram = new Uint32Array(256);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < width * height * 4; i += 4 * step) {
    const value = luma(data, i);
    histogram[value] += 1;
    sum += value;
    count += 1;
  }
  const percentile = (p) => {
    const target = Math.max(1, Math.round(count * p));
    let seen = 0;
    for (let value = 0; value < 256; value += 1) {
      seen += histogram[value];
      if (seen >= target) return value;
    }
    return 255;
  };
  const low = percentile(0.02);
  const high = percentile(0.98);
  return { mean: sum / count, low, high, range: high - low };
}

export function needsEnhancement(stats) {
  return (
    Boolean(stats) && (stats.mean < DARK_MEAN || stats.range < LOW_CONTRAST)
  );
}

/**
 * A grayscale copy with luma stretched so stats.low -> 0 and stats.high -> 255.
 * Returns the input unchanged when there is nothing to stretch (flat frame).
 */
export function enhanceFrame(imageData, stats = frameStats(imageData)) {
  if (!stats || stats.high <= stats.low) return imageData;
  const { data, width, height } = imageData;
  const out = new Uint8ClampedArray(data.length);
  const scale = 255 / (stats.high - stats.low);
  const table = new Uint8ClampedArray(256);
  for (let value = 0; value < 256; value += 1)
    table[value] = (value - stats.low) * scale;
  for (let i = 0; i < data.length; i += 4) {
    const value = table[luma(data, i)];
    out[i] = value;
    out[i + 1] = value;
    out[i + 2] = value;
    out[i + 3] = 255;
  }
  return { data: out, width, height };
}

/**
 * A `decode` function for QrScanner: plain decode first, then an enhanced
 * retry on dim/flat frames. `onLight("dark" | "ok")` reports when the scene
 * stays dark for DARK_FRAMES failed frames (suggest the torch) and when it
 * recovers; it is called only on changes.
 */
export function createGateDecoder({ decode = decodeImageData, onLight } = {}) {
  let darkStreak = 0;
  let light = "ok";

  function report(next) {
    if (next === light) return;
    light = next;
    onLight?.(next);
  }

  function decodeFrame(imageData) {
    if (!imageData) return null;
    const text = decode(imageData);
    if (text !== null && text !== undefined) {
      darkStreak = 0;
      report("ok");
      return text;
    }
    const stats = frameStats(imageData);
    if (!stats) return null;
    // Brightness decides the torch hint; contrast only decides the retry.
    if (stats.mean < DARK_MEAN) {
      darkStreak += 1;
      if (darkStreak >= DARK_FRAMES) report("dark");
    } else {
      darkStreak = 0;
      report("ok");
    }
    // A perfectly flat frame (lens covered, blank wall) has nothing to stretch.
    if (!needsEnhancement(stats) || stats.range === 0) return null;
    const enhanced = decode(enhanceFrame(imageData, stats));
    return enhanced === undefined ? null : enhanced;
  }

  decodeFrame.light = () => light;
  return decodeFrame;
}
