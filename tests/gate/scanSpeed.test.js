// GATE-03: faster reads, checked on the camera sizes of different devices.
//
// Each device below gets real frames: a ticket QR (made with the wallet's QR
// code) painted onto a textured background at the device's camera size, then
// read exactly as the gate reads it (the planned square or full frame, scaled
// the way drawImage scales it) and decoded with the gate's real decoder.
import { describe, expect, it } from "vitest";
import { createGateDecoder } from "../../apps/gate-scanner/src/camera/lowLight.js";
import {
  CENTER_SIZES,
  FULL_EVERY,
  START_LEVEL,
  TARGET_PPM,
  createGateScan,
  createScanTuning,
  modulePixels,
  planRead,
} from "../../apps/gate-scanner/src/camera/scanPlan.js";
import { decodeImageData } from "../../packages/ui/src/QrScanner.jsx";
import { qrMatrix } from "../../packages/ui/src/QrCode.jsx";
import { encodeCompactResponse } from "../../packages/ui/src/gatePayload.js";

// A gate response exactly as the wallet's QR carries it (JSON, about 560 bytes:
// a dense version-17 code, the hardest thing the gate reads).
const PAYLOAD = JSON.stringify({
  v: 1,
  type: "gate-response",
  event_id: "bahar-senligi-2027",
  gate_id: "north-1",
  ticket_id: `${"ab".repeat(32)}:0`,
  outpoint: `${"cd".repeat(32)}:0`,
  nonce: "ef".repeat(32),
  issued_at: 1810000000,
  expires_at: 1810000060,
  pubkey: "02" + "11".repeat(32),
  sig: "9a".repeat(64),
});

// Camera sizes the gate meets: phones in portrait and landscape, a cheap phone,
// a tablet and a laptop webcam.
const DEVICES = {
  "phone 1080p portrait": [1080, 1920],
  "phone 720p portrait": [720, 1280],
  "phone 720p landscape": [1280, 720],
  "budget phone 480p": [640, 480],
  "tablet 1440p": [2560, 1440],
  "laptop webcam": [1280, 720],
};

/**
 * A width x height camera frame: a darker, uneven surrounding (hand, room), the
 * phone screen as a light card, the wallet's QR on it with its 4-module margin,
 * and sensor noise over everything. `size` is the code's side as a fraction of
 * the shorter frame side, (`cx`, `cy`) its center, `dim` the scene brightness.
 */
function frame(width, height, { size = 0.45, cx = 0.5, cy = 0.5, dim = 1, seed: start = 7, payload = PAYLOAD } = {}) {
  const data = new Uint8ClampedArray(width * height * 4);
  const modules = qrMatrix(payload, "M");
  const count = modules.length + 8; // quiet zone of 4 modules each side
  const side = Math.round(Math.min(width, height) * size);
  const cell = side / count;
  const left = Math.round(width * cx - side / 2);
  const top = Math.round(height * cy - side / 2);
  const card = Math.round(side * 0.12); // screen border around the code
  let seed = start;
  const noise = () => {
    seed = (seed * 48271) % 2147483647;
    return (seed % 13) - 6; // ±6 levels of sensor noise
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let v = 90 + (70 * (x + y)) / (width + height); // uneven room light
      const qx = x - left;
      const qy = y - top;
      if (qx >= -card && qy >= -card && qx < side + card && qy < side + card) v = 232; // screen
      if (qx >= 0 && qy >= 0 && qx < side && qy < side) {
        // Area coverage of dark modules (3 x 3 samples): edges blur as through a lens.
        let darkness = 0;
        for (let sy = 0; sy < 3; sy += 1) {
          for (let sx = 0; sx < 3; sx += 1) {
            const row = Math.floor((qy + (sy + 0.5) / 3) / cell) - 4;
            const col = Math.floor((qx + (sx + 0.5) / 3) / cell) - 4;
            if (modules[row]?.[col] === true) darkness += 1;
          }
        }
        v = 236 - ((236 - 28) * darkness) / 9;
      }
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = (v + noise()) * dim;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/** What drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh) + getImageData give (box-sampled). */
function draw(source, plan) {
  const { sx, sy, sw, sh, dw, dh } = plan;
  const out = new Uint8ClampedArray(dw * dh * 4);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y += 1) {
    for (let x = 0; x < dw; x += 1) {
      const x0 = Math.floor(sx + x * fx);
      const y0 = Math.floor(sy + y * fy);
      const x1 = Math.max(x0 + 1, Math.floor(sx + (x + 1) * fx));
      const y1 = Math.max(y0 + 1, Math.floor(sy + (y + 1) * fy));
      let r = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          r += source.data[(yy * source.width + xx) * 4];
          n += 1;
        }
      }
      const o = (y * dw + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = r / n;
      out[o + 3] = 255;
    }
  }
  return { data: out, width: dw, height: dh };
}

/**
 * A fake <video> + <canvas>, so createGateScan runs unchanged. `sources` are
 * successive camera frames (a hand never holds still: each is shifted a little
 * and has its own noise); the camera cycles through them.
 */
function camera(sources) {
  const list = Array.isArray(sources) ? sources : [sources];
  const first = list[0];
  const video = { readyState: 4, videoWidth: first.width, videoHeight: first.height, currentTime: 0 };
  let index = -1;
  let drawn = null;
  const context = {
    drawImage(_v, sx, sy, sw, sh, _dx, _dy, dw, dh) {
      drawn = draw(list[index % list.length], { sx, sy, sw, sh, dw, dh });
    },
    getImageData: () => drawn,
  };
  const canvas = { width: 0, height: 0, getContext: () => context };
  return {
    video,
    canvas,
    next: () => {
      index += 1;
      video.currentTime += 1 / 30;
    },
  };
}

/** Three successive frames of a hand-held code: shifted by a few pixels, fresh noise. */
function handHeld(width, height, options = {}) {
  const { cx = 0.5, cy = 0.5 } = options;
  return [0, 1, 2].map((k) =>
    frame(width, height, { ...options, cx: cx + (k * 3) / width, cy: cy + (k * 2) / height, seed: 7 + k }),
  );
}

function readUntilFound(sources, { level = START_LEVEL, max = FULL_EVERY } = {}) {
  const tuning = createScanTuning({ start: level });
  const scan = createGateScan({ decode: createGateDecoder(), tuning, now: () => 0 });
  const cam = camera(sources);
  for (let read = 1; read <= max; read += 1) {
    cam.next();
    const text = scan.decode(scan.capture(cam.video, cam.canvas));
    if (text) return { text, read, stats: scan.stats };
  }
  return { text: null, read: null, stats: scan.stats };
}

/** How much of the shorter side the code must fill on this camera to reach TARGET_PPM at full resolution. */
function closeEnough(w, h, fraction) {
  return Math.min(0.9, Math.max(fraction, (1.05 * TARGET_PPM * 101) / Math.min(w, h)));
}

// The scanner reads 10 frames a second (SCAN_INTERVAL_MS): "within 3 reads" is 0.3 s.
describe("every device reads a ticket held in the middle within 3 reads", () => {
  for (const [name, [w, h]] of Object.entries(DEVICES)) {
    it(name, { timeout: 60_000 }, () => {
      const result = readUntilFound(handHeld(w, h, { size: closeEnough(w, h, 0.5) }), { max: 3 });
      expect(result.text).toBe(PAYLOAD);
    });
  }
});

describe("a ticket held off-center is read within two full-frame reads", () => {
  for (const [name, [w, h]] of Object.entries(DEVICES)) {
    it(name, { timeout: 120_000 }, () => {
      const size = closeEnough(w, h, 0.5);
      for (const [corner, [x, y]] of Object.entries({ "top-left": [0.3, 0.3], "bottom-right": [0.7, 0.7] })) {
        // Toward the corner, as far as the code (and its screen border) stays in the frame.
        const half = size * Math.min(w, h) * 0.62;
        const cx = Math.min(Math.max(x, half / w), 1 - half / w);
        const cy = Math.min(Math.max(y, half / h), 1 - half / h);
        const result = readUntilFound(handHeld(w, h, { size, cx, cy }), { max: 2 * FULL_EVERY });
        expect(result.text, `${name} ${corner}`).toBe(PAYLOAD);
      }
    });
  }
});

it("a dim door still reads through the low-light retry", { timeout: 60_000 }, () => {
  const result = readUntilFound(handHeld(1280, 720, { size: 0.55, dim: 0.3 }), { max: 3 });
  expect(result.text).toBe(PAYLOAD);
});

describe("what each read looks at", () => {
  it("gives the dense code TARGET_PPM where GATE-02's 640 px frame gave far less", () => {
    for (const [w, h] of Object.values(DEVICES)) {
      if (w * h <= 640 * 480) continue; // read whole at full resolution
      const center = planRead(w, h, 0);
      const full = planRead(w, h, FULL_EVERY - 1);
      const wanted = Math.min(TARGET_PPM, (Math.min(w, h) * 0.5) / 101) - 0.01; // a 720p camera has no more
      expect(modulePixels(w, h, center, 0.5), `${w}x${h} center`).toBeGreaterThanOrEqual(wanted);
      expect(modulePixels(w, h, full, 0.5), `${w}x${h} full`).toBeGreaterThanOrEqual(wanted);
      const gate02 = { sw: w, dw: Math.min(w, 640) };
      if (w > h) expect(modulePixels(w, h, gate02, 0.5)).toBeLessThan(2.5); // landscape: hardly ever read
    }
  });

  it("keeps the center reads near TARGET_PPM on every level", () => {
    for (const [w, h] of Object.values(DEVICES)) {
      for (let level = 0; level < CENTER_SIZES.length; level += 1) {
        const center = planRead(w, h, 0, level);
        const atSource = (Math.min(w, h) * 0.5) / 101;
        expect(modulePixels(w, h, center, 0.5)).toBeGreaterThanOrEqual(Math.min(TARGET_PPM - 0.05, atSource));
      }
    }
  });

  it("reads half the frame's pixels or fewer in the middle", () => {
    for (const [w, h] of Object.values(DEVICES)) {
      if (w * h <= 640 * 480) continue;
      const center = planRead(w, h, 0);
      expect(center.dw * center.dh).toBeLessThanOrEqual((w * h) / 2);
    }
  });

  it("takes less time to decode the center than a full frame of the same detail", () => {
    const source = frame(1280, 720, { size: 0.12, cx: 0.1, cy: 0.12 }); // nothing readable in the middle
    const center = draw(source, planRead(1280, 720, 0));
    const full = draw(source, planRead(1280, 720, FULL_EVERY - 1));
    const median = (image) => {
      const times = [];
      for (let i = 0; i < 7; i += 1) {
        const start = performance.now();
        decodeImageData(image);
        times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[3];
    };
    median(full); // warm up the JIT
    expect(median(center)).toBeLessThan(median(full));
  });

  it("reads the whole frame every FULL_EVERY-th time, and small frames always whole", () => {
    const kinds = Array.from({ length: 8 }, (_, read) => planRead(1280, 720, read).kind);
    expect(kinds).toEqual(["center", "center", "center", "full", "center", "center", "center", "full"]);
    expect(planRead(640, 480, 0)).toMatchObject({ kind: "full", dw: 640, dh: 480 });
  });

  it("never asks drawImage to read outside the frame or to scale up", () => {
    for (const [w, h] of [...Object.values(DEVICES), [300, 200], [200, 300], [3840, 2160]]) {
      for (let level = 0; level < CENTER_SIZES.length; level += 1) {
        for (let read = 0; read < FULL_EVERY; read += 1) {
          const p = planRead(w, h, read, level);
          expect(p.sx >= 0 && p.sy >= 0 && p.sx + p.sw <= w && p.sy + p.sh <= h).toBe(true);
          expect(p.dw <= p.sw && p.dh <= p.sh).toBe(true);
        }
      }
    }
  });
});

describe("per-device tuning", () => {
  it("steps down on a slow device until reads fit, one level at a time", () => {
    const tuning = createScanTuning();
    for (let i = 0; i < 40; i += 1) tuning.record(90);
    expect(tuning.level).toBe(CENTER_SIZES.length - 1);
    expect(tuning.changes.map((c) => [c.from, c.to])).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it("steps up on a fast device and holds in between", () => {
    const fast = createScanTuning({ start: 2 });
    for (let i = 0; i < 40; i += 1) fast.record(5);
    expect(fast.level).toBe(0);
    const steady = createScanTuning();
    for (let i = 0; i < 40; i += 1) steady.record(40);
    expect(steady.level).toBe(START_LEVEL);
    expect(steady.changes).toEqual([]);
  });

  it("does not react to one slow read", () => {
    const tuning = createScanTuning();
    tuning.record(500);
    tuning.record(30);
    tuning.record(30);
    expect(tuning.level).toBe(START_LEVEL);
    tuning.record(Number.NaN);
    tuning.record(-1);
    expect(tuning.averageMs).toBeGreaterThan(0);
  });

  it("the scan records read + decode time for the tuning", () => {
    let clock = 0;
    const tuning = createScanTuning();
    const decode = () => {
      clock += 80; // a slow phone
      return null;
    };
    const scan = createGateScan({ decode, tuning, now: () => clock });
    const cam = camera(frame(1280, 720));
    for (let i = 0; i < 12; i += 1) {
      cam.next();
      scan.decode(scan.capture(cam.video, cam.canvas));
    }
    expect(tuning.level).toBeGreaterThan(START_LEVEL);
  });
});

describe("capture", () => {
  it("skips a read when the camera has no new frame", () => {
    const scan = createGateScan({ decode: decodeImageData, now: () => 0 });
    const cam = camera(frame(640, 480));
    cam.next();
    expect(scan.capture(cam.video, cam.canvas)).not.toBeNull();
    expect(scan.capture(cam.video, cam.canvas)).toBeNull(); // same currentTime
    cam.next();
    expect(scan.capture(cam.video, cam.canvas)).not.toBeNull();
    expect(scan.stats.skipped).toBe(1);
  });

  it("waits for the first frame", () => {
    const scan = createGateScan({ decode: decodeImageData });
    expect(scan.capture({ readyState: 1, videoWidth: 0, videoHeight: 0 }, {})).toBeNull();
    expect(scan.capture(null, {})).toBeNull();
    expect(scan.decode(null)).toBeNull();
  });
});

// GATE-06: the wallet now shows the compact answer (65 modules with the quiet
// zone instead of 101), so the same camera reads it from farther away.
describe("the compact answer", () => {
  const COMPACT = encodeCompactResponse(JSON.parse(PAYLOAD));

  it("is read on a 480p camera at a size where the JSON answer is not", { timeout: 60_000 }, () => {
    const size = 0.55; // JSON: 480 * 0.55 / 101 = 2.6 px/module; compact: 4.1
    const json = readUntilFound(handHeld(640, 480, { size }), { max: 3 });
    const compact = readUntilFound(handHeld(640, 480, { size, payload: COMPACT }), { max: 3 });
    expect(json.text).toBe(null);
    expect(compact.text).toBe(COMPACT);
  });

  it("is read in the middle of every device from 36% less of the frame", { timeout: 60_000 }, () => {
    for (const [name, [w, h]] of Object.entries(DEVICES)) {
      const size = closeEnough(w, h, 0.5) * (65 / 101);
      const result = readUntilFound(handHeld(w, h, { size, payload: COMPACT }), { max: 3 });
      expect(result.text, name).toBe(COMPACT);
    }
  });
});
