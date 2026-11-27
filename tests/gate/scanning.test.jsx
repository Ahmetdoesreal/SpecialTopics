// @vitest-environment jsdom
// GATE-02: continuous scanning, low-light decoding and the torch.
import { decodeImageData, qrMatrix } from "@campus-tickets/ui";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { CameraGate } from "../../apps/gate-scanner/src/camera/CameraGate.jsx";
import {
  DARK_FRAMES,
  createGateDecoder,
  enhanceFrame,
  frameStats,
  needsEnhancement,
} from "../../apps/gate-scanner/src/camera/lowLight.js";
import {
  improveFocus,
  setTorch,
  torchSupported,
  videoTrack,
} from "../../apps/gate-scanner/src/camera/torch.js";
import {
  REPEAT_WINDOW_MS,
  createRepeatFilter,
  loadScanSettings,
  saveScanSettings,
  scannerPaused,
} from "../../apps/gate-scanner/src/checkin/scanMode.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), map };
}

/** A QR code drawn into RGBA pixels: `dark`/`light` luma, 4 px modules, 4-module quiet zone. */
function qrFrame(text, { dark = 0, light = 255, scale = 4, noise = 0 } = {}) {
  const matrix = qrMatrix(text);
  const size = (matrix.length + 8) * scale;
  const data = new Uint8ClampedArray(size * size * 4);
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const row = Math.floor(y / scale) - 4;
      const col = Math.floor(x / scale) - 4;
      const isDark = matrix[row]?.[col] === true;
      const value = (isDark ? dark : light) + Math.round((random() - 0.5) * noise);
      const i = (y * size + x) * 4;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
      data[i + 3] = 255;
    }
  }
  return { data, width: size, height: size };
}

function flatFrame(value, size = 32) {
  const data = new Uint8ClampedArray(size * size * 4).fill(value);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { data, width: size, height: size };
}

const TEXT = JSON.stringify({ v: 1, type: "gate-response", ticket_id: "x" });

// --- Low light -----------------------------------------------------------------------------------

describe("frame statistics and enhancement", () => {
  it("measures brightness and contrast", () => {
    const bright = frameStats(qrFrame("hello"));
    expect(bright.low).toBe(0);
    expect(bright.high).toBe(255);
    expect(needsEnhancement(bright)).toBe(false);
    const dim = frameStats(qrFrame("hello", { dark: 10, light: 50 }));
    expect(dim.mean).toBeLessThan(50);
    expect(dim.range).toBe(40);
    expect(needsEnhancement(dim)).toBe(true);
    expect(frameStats(null)).toBeNull();
  });

  it("stretches a dim frame to full range", () => {
    const frame = qrFrame("hello", { dark: 10, light: 50 });
    const enhanced = enhanceFrame(frame);
    const stats = frameStats(enhanced);
    expect([stats.low, stats.high]).toEqual([0, 255]);
    expect(enhanced.width).toBe(frame.width);
    expect(frame.data[0]).toBe(50); // the input is not modified
  });

  it("leaves a flat frame alone", () => {
    const frame = flatFrame(20);
    expect(enhanceFrame(frame)).toBe(frame);
  });
});

describe("gate decoder", () => {
  it("decodes a well-lit code without enhancement", () => {
    const decode = vi.fn(decodeImageData);
    expect(createGateDecoder({ decode })(qrFrame(TEXT))).toBe(TEXT);
    expect(decode).toHaveBeenCalledOnce();
  });

  it("decodes a dim, noisy code from the door", () => {
    expect(createGateDecoder()(qrFrame(TEXT, { dark: 18, light: 52, noise: 12 }))).toBe(TEXT);
  });

  it("retries a dim frame after enhancing it", () => {
    // A decoder that only reads full-contrast frames, like a weak binarizer.
    const decode = vi.fn((frame) => (frameStats(frame).range > 200 ? "read" : null));
    expect(createGateDecoder({ decode })(qrFrame(TEXT, { dark: 10, light: 60 }))).toBe("read");
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it("does not retry a bright frame that simply has no code", () => {
    const decode = vi.fn(() => null);
    expect(createGateDecoder({ decode })(flatFrame(200))).toBeNull();
    expect(decode).toHaveBeenCalledOnce();
  });

  it("reports a dark scene after several dark frames, and recovery once", () => {
    const onLight = vi.fn();
    const decodeFrame = createGateDecoder({ decode: () => null, onLight });
    for (let i = 0; i < DARK_FRAMES - 1; i += 1) decodeFrame(flatFrame(10));
    expect(onLight).not.toHaveBeenCalled();
    decodeFrame(flatFrame(10));
    decodeFrame(flatFrame(10));
    expect(onLight.mock.calls).toEqual([["dark"]]);
    expect(decodeFrame.light()).toBe("dark");
    decodeFrame(flatFrame(200));
    expect(onLight.mock.calls).toEqual([["dark"], ["ok"]]);
    expect(decodeFrame(null)).toBeNull();
  });
});

// --- Torch ---------------------------------------------------------------------------------------

function fakeTrack(caps = {}, { reject = false } = {}) {
  return {
    kind: "video",
    stop: vi.fn(),
    onended: null,
    getCapabilities: () => caps,
    applyConstraints: vi.fn(() => (reject ? Promise.reject(new Error("no")) : Promise.resolve())),
  };
}

describe("torch helpers", () => {
  it("finds the video track and its torch", () => {
    const track = fakeTrack({ torch: true });
    expect(videoTrack({ getVideoTracks: () => [track] })).toBe(track);
    expect(videoTrack({ getTracks: () => [{ kind: "audio" }, track] })).toBe(track);
    expect(videoTrack(null)).toBeNull();
    expect(torchSupported(track)).toBe(true);
    expect(torchSupported(fakeTrack({}))).toBe(false);
    expect(torchSupported({ getCapabilities: () => { throw new Error("x"); } })).toBe(false);
    expect(torchSupported(null)).toBe(false);
  });

  it("switches the torch with an advanced constraint", async () => {
    const track = fakeTrack({ torch: true });
    await expect(setTorch(track, true)).resolves.toBe(true);
    expect(track.applyConstraints).toHaveBeenCalledWith({ advanced: [{ torch: true }] });
    await expect(setTorch(fakeTrack({}), true)).rejects.toThrow("not supported");
  });

  it("asks for continuous focus and exposure only where offered", async () => {
    const track = fakeTrack({ focusMode: ["manual", "continuous"], exposureMode: ["continuous"] });
    await expect(improveFocus(track)).resolves.toEqual({
      focusMode: "continuous",
      exposureMode: "continuous",
    });
    expect(track.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: "continuous", exposureMode: "continuous" }],
    });
    await expect(improveFocus(fakeTrack({ focusMode: ["manual"] }))).resolves.toEqual({});
    const refusing = fakeTrack({ focusMode: ["continuous"] }, { reject: true });
    await expect(improveFocus(refusing)).resolves.toEqual({});
  });
});

// --- Camera view ---------------------------------------------------------------------------------

describe("camera view", () => {
  let play;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  async function openCamera(track, props = {}) {
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
    render(
      <CameraGate
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        onDecode={props.onDecode ?? (() => {})}
        decode={props.decode}
        paused={props.paused}
        scannerProps={{ capture: props.capture ?? (() => null), intervalMs: 100 }}
      />,
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
  }

  it("offers the torch where the camera has one", async () => {
    const track = fakeTrack({ torch: true });
    await openCamera(track);
    const button = screen.getByRole("button", { name: "Feneri aç" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    await act(async () => fireEvent.click(button));
    expect(track.applyConstraints).toHaveBeenLastCalledWith({ advanced: [{ torch: true }] });
    expect(screen.getByRole("button", { name: "Feneri kapat" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("hides the torch button where there is none, and says when switching fails", async () => {
    await openCamera(fakeTrack({}));
    expect(screen.queryByRole("button", { name: /Fener/ })).toBeNull();
    cleanup();
    const refusing = fakeTrack({ torch: true }, { reject: true });
    await openCamera(refusing);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Feneri aç" })));
    expect(screen.getByText("Fener açılamadı.")).toBeTruthy();
  });

  it("suggests the torch when the scene stays dark", async () => {
    await openCamera(fakeTrack({ torch: true }), {
      capture: () => flatFrame(8),
      decode: () => null,
    });
    await act(() => vi.advanceTimersByTimeAsync(100 * DARK_FRAMES));
    expect(screen.getByText("Ortam karanlık.")).toBeTruthy();
    expect(screen.getByText(/Feneri açın/)).toBeTruthy();
  });

  it("reads codes through the low-light decoder", async () => {
    const onDecode = vi.fn();
    const frame = qrFrame(TEXT, { dark: 15, light: 55 });
    await openCamera(fakeTrack({}), { capture: () => frame, onDecode });
    await act(() => vi.advanceTimersByTimeAsync(100));
    // GATE-06: the capture time of the frame comes from the gate's own capture,
    // which this test replaces, so there is none here.
    expect(onDecode).toHaveBeenCalledWith(TEXT, { frameAt: null });
    expect(screen.getByText("Taranıyor…")).toBeTruthy();
  });

  it("stops reading while paused", async () => {
    const onDecode = vi.fn();
    await openCamera(fakeTrack({}), { capture: () => qrFrame(TEXT), onDecode, paused: true });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(onDecode).not.toHaveBeenCalled();
    expect(screen.getByText("Tarama duraklatıldı")).toBeTruthy();
  });
});

// --- Scan mode -----------------------------------------------------------------------------------

describe("scan mode", () => {
  it("lets a text through once per window", () => {
    let now = 0;
    const accept = createRepeatFilter({ now: () => now });
    expect(accept("a")).toBe(true);
    expect(accept("a")).toBe(false);
    expect(accept("b")).toBe(true);
    now = REPEAT_WINDOW_MS - 1;
    expect(accept("a")).toBe(false);
    now = REPEAT_WINDOW_MS;
    expect(accept("a")).toBe(true);
  });

  it("is continuous by default and remembers the choice", () => {
    const storage = memoryStorage();
    expect(loadScanSettings(storage)).toEqual({ continuous: true });
    saveScanSettings({ continuous: false }, storage);
    expect(loadScanSettings(storage)).toEqual({ continuous: false });
    expect(loadScanSettings(memoryStorage({ "campus-tickets-gate-scan": "{bad" }))).toEqual({
      continuous: true,
    });
  });

  it("pauses only in one-at-a-time mode while a result shows", () => {
    expect(scannerPaused({ continuous: true, showingResult: true })).toBe(false);
    expect(scannerPaused({ continuous: false, showingResult: true })).toBe(true);
    expect(scannerPaused({ continuous: false, showingResult: false })).toBe(false);
  });
});

// --- At the station ------------------------------------------------------------------------------

describe("continuous scanning at the station", () => {
  let play;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  const CHALLENGE = {
    v: 1,
    type: "gate-challenge",
    event_id: "spring-fest-2027",
    gate_id: "north-1",
    nonce: "11".repeat(32),
    issued_at: 1_810_000_000,
    expires_at: 1_810_000_060,
  };
  const response = (ticket) =>
    JSON.stringify({ v: 1, type: "gate-response", ticket_id: ticket, nonce: CHALLENGE.nonce });

  async function station(storage) {
    let frame = null;
    const verify = vi.fn(async (body) => ({ result: "accepted", ticket_id: body.ticket_id }));
    const stream = { getTracks: () => [{ stop: vi.fn() }] };
    render(
      <App
        api={{ createChallenge: vi.fn().mockResolvedValue(CHALLENGE), verify }}
        storage={storage}
        now={() => (CHALLENGE.issued_at + 5) * 1000}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, decode: (text) => text, intervalMs: 100, cooldownMs: 0 }}
        feedbackFactory={() => ({ unlock: vi.fn(), play: vi.fn(), close: vi.fn() })}
        holdMs={{ accepted: 5000, rejected: 5000, local: 5000, error: 5000 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    const show = async (text, ms = 100) => {
      frame = text;
      await act(() => vi.advanceTimersByTimeAsync(ms));
    };
    return { verify, show };
  }

  const settings = (extra = {}) =>
    memoryStorage({
      "campus-tickets-gate-settings": JSON.stringify({
        eventId: CHALLENGE.event_id,
        gateId: CHALLENGE.gate_id,
      }),
      ...extra,
    });

  it("verifies a held-up screen once, then the next guest without a tap", async () => {
    const { verify, show } = await station(settings());
    await show(response("aa:1"), 1000); // the same screen, read ten times
    expect(verify).toHaveBeenCalledOnce();
    await show(response("bb:2"));
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify.mock.calls[1][0].ticket_id).toBe("bb:2");
  });

  it("one-at-a-time mode waits for the operator after each result", async () => {
    const { verify, show } = await station(settings());
    fireEvent.click(screen.getByRole("button", { name: "Sürekli tarama" }));
    expect(screen.getByRole("button", { name: "Tek tek tarama" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    await show(response("aa:1"));
    expect(verify).toHaveBeenCalledOnce();
    expect(screen.getByText("Tarama duraklatıldı")).toBeTruthy();
    await show(response("bb:2"), 500);
    expect(verify).toHaveBeenCalledOnce();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Devam" })));
    await show(response("bb:2"));
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("remembers one-at-a-time mode", async () => {
    const storage = settings({ "campus-tickets-gate-scan": JSON.stringify({ continuous: false }) });
    await station(storage);
    expect(screen.getByRole("button", { name: "Tek tek tarama" })).toBeTruthy();
  });
});
