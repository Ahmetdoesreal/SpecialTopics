// @vitest-environment jsdom
// GATE-06: the check-in timing tool.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCompactResponse, qrMatrix } from "../../packages/ui/src/index.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { loadTimingSetting } from "../../apps/gate-scanner/src/checkin/CheckIn.jsx";
import {
  TARGET_MS,
  createCheckinTiming,
  percentile,
  phasesOf,
  summarize,
} from "../../apps/gate-scanner/src/timing/checkinTiming.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };

// --- The numbers -------------------------------------------------------------------------

describe("percentile", () => {
  it("uses the nearest rank and ignores missing values", () => {
    const values = [5, 1, 4, 2, 3, null, Number.NaN];
    expect(percentile(values, 0.5)).toBe(3);
    expect(percentile(values, 0.95)).toBe(5);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile([], 0.5)).toBe(null);
  });
});

describe("phasesOf", () => {
  it("splits an online check-in into read, check, verify and render", () => {
    expect(phasesOf({ frame: 100, decoded: 160, sent: 162, answered: 400, shown: 416 })).toEqual({
      read: 60,
      check: 2,
      verify: 238,
      render: 16,
      total: 316,
    });
  });

  it("has no verify phase for a local refusal", () => {
    expect(phasesOf({ frame: 0, decoded: 50, shown: 70 })).toEqual({
      read: 50,
      check: 20,
      verify: null,
      render: null,
      total: 70,
    });
  });

  it("counts from the decode when the frame time is unknown", () => {
    expect(phasesOf({ frame: null, decoded: 10, sent: 11, answered: 30, shown: 40 })).toMatchObject({
      read: null,
      total: 30,
    });
  });
});

describe("summarize", () => {
  const record = (total, verify) => ({ phases: { read: 50, check: 1, verify, render: 16, total } });

  it("counts check-ins under the target and names the slowest phase", () => {
    const summary = summarize([record(300, 200), record(2500, 2400), record(400, 300)]);
    expect(summary.count).toBe(3);
    expect(summary.underTarget).toBe(2);
    expect(summary.target).toBe(TARGET_MS);
    expect(summary.bottleneck).toBe("verify");
    expect(summary.stats.total).toEqual({ count: 3, p50: 400, p95: 2500, max: 2500 });
  });

  it("is empty without check-ins", () => {
    const summary = summarize([]);
    expect(summary.count).toBe(0);
    expect(summary.bottleneck).toBe(null);
    expect(summary.stats.total.p95).toBe(null);
  });
});

describe("createCheckinTiming", () => {
  it("records marks, keeps the last ones and exports rounded phases", () => {
    let t = 0;
    const onChange = vi.fn();
    const timing = createCheckinTiming({ now: () => t, limit: 2, onChange });
    for (let n = 0; n < 3; n += 1) {
      const handle = timing.begin(t);
      t += 40.04;
      timing.mark(handle, "decoded");
      timing.mark(handle, "sent");
      t += 100;
      timing.mark(handle, "answered");
      t += 16;
      expect(timing.finish(handle, "accepted").phases.total).toBeCloseTo(156.04);
      expect(timing.finish(handle, "accepted")).toBe(null); // once only
    }
    expect(timing.records()).toHaveLength(2);
    expect(onChange).toHaveBeenCalledTimes(3);
    const report = timing.export();
    expect(report.target_ms).toBe(2000);
    expect(report.checkins[0]).toEqual({
      outcome: "accepted",
      read_ms: 40,
      check_ms: 0,
      verify_ms: 100,
      render_ms: 16,
      total_ms: 156,
    });
    expect(report.summary.underTarget).toBe(2);
    timing.clear();
    expect(timing.records()).toEqual([]);
  });

  it("ignores unknown marks and missing handles", () => {
    const timing = createCheckinTiming({ now: () => 1 });
    const handle = timing.begin();
    timing.mark(handle, "nonsense");
    timing.mark(null, "sent");
    expect(handle.marks).toEqual({ frame: null, decoded: 1 });
    expect(timing.finish(null, "x")).toBe(null);
  });
});

describe("loadTimingSetting", () => {
  it("is on with ?timing or when saved", () => {
    const storage = (value) => ({ getItem: () => value });
    expect(loadTimingSetting(storage(null), "?timing")).toBe(true);
    expect(loadTimingSetting(storage("on"), "")).toBe(true);
    expect(loadTimingSetting(storage(null), "?x=1")).toBe(false);
    expect(loadTimingSetting({ getItem: () => { throw new Error("blocked"); } }, "")).toBe(false);
  });
});

// --- At the gate -------------------------------------------------------------------------

function toImageData(matrix, scale = 4, margin = 4) {
  const size = (matrix.length + 2 * margin) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  matrix.forEach((cells, row) =>
    cells.forEach((dark, col) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const i = (((row + margin) * scale + dy) * size + (col + margin) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }),
  );
  return { data, width: size, height: size };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
    map,
  };
}

describe("timing card", () => {
  let clock;
  let play;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 5) * 1000;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
    delete globalThis.campusGateTiming;
  });

  async function renderGate(verify) {
    const storage = memoryStorage({ "campus-tickets-gate-settings": JSON.stringify(SETTINGS) });
    let frame = null;
    const api = {
      createChallenge: vi.fn().mockResolvedValue(CHALLENGE),
      verify: verify ?? vi.fn().mockResolvedValue({ result: "accepted", ticket_id: RESPONSE.ticket_id }),
    };
    render(
      <App
        api={api}
        storage={storage}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop() {} }] }) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 10_000 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    return { storage, api, show: (text) => (frame = toImageData(qrMatrix(text))) };
  }

  it("is off until switched on, then times each check-in and remembers the choice", async () => {
    const { storage, show } = await renderGate();
    expect(screen.queryByText("Zamanlama ölçümü", { selector: "h2, h3, .ct-card__title" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Zamanlama ölçümü" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(storage.map.get("campus-tickets-gate-timing")).toBe("on");
    expect(screen.getByText("Henüz ölçülmüş giriş yok. Bir bilet okutun.")).toBeTruthy();
    expect(globalThis.campusGateTiming).toBeTruthy();

    show(encodeCompactResponse(RESPONSE));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(50)); // the next paint
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    expect(screen.getByText(/1 girişin 1 tanesi 2 sn içinde/)).toBeTruthy();
    const table = screen.getByRole("table", { name: "Aşama süreleri" });
    const rows = within(table).getAllByRole("row").map((row) => row.querySelector("th").textContent);
    expect(rows).toEqual(["Aşama", "QR çözme", "Yanıt denetimi", "Doğrulama (API)", "Ekrana yansıma", "Toplam"]);
    const [record] = globalThis.campusGateTiming.records();
    expect(record.outcome).toBe("accepted");
    expect(Number.isFinite(record.marks.sent) && Number.isFinite(record.marks.answered)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Ölçümleri sil" }));
    expect(screen.getByText("Henüz ölçülmüş giriş yok. Bir bilet okutun.")).toBeTruthy();
    fireEvent.click(toggle);
    expect(storage.map.has("campus-tickets-gate-timing")).toBe(false);
  });

  it("times a local refusal without a verify phase", async () => {
    const verify = vi.fn();
    const { show } = await renderGate(verify);
    fireEvent.click(screen.getByRole("button", { name: "Zamanlama ölçümü" }));

    show(JSON.stringify({ ...RESPONSE, nonce: "00".repeat(32) })); // an old QR: refused here
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(50));
    const [local] = globalThis.campusGateTiming.records();
    expect(local.outcome).toBe("other_challenge");
    expect(local.phases.verify).toBe(null);
    expect(verify).not.toHaveBeenCalled();
  });

  it("exports the measurements as a JSON file", async () => {
    const { show } = await renderGate();
    fireEvent.click(screen.getByRole("button", { name: "Zamanlama ölçümü" }));
    show(encodeCompactResponse(RESPONSE));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(50)); // the next paint
    const createObjectURL = vi.fn(() => "blob:report");
    const revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Ölçümleri indir (JSON)" }));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const blob = createObjectURL.mock.calls[0][0];
      const text = await new Promise((done) => {
        const reader = new FileReader(); // jsdom's Blob has no text()
        reader.onload = () => done(reader.result);
        reader.readAsText(blob);
      });
      const report = JSON.parse(text);
      expect(report.checkins).toHaveLength(1);
      expect(report.checkins[0].outcome).toBe("accepted");
      expect(click).toHaveBeenCalled();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:report");
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
      click.mockRestore();
    }
  });
});
