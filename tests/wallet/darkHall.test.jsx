// @vitest-environment jsdom
// WALLET-06: readable in a dark hall. Text keeps its full contrast (no dimmed
// cards), nothing is smaller than 15 px, the response QR is big and on white,
// the countdown is large, and the screen stays on while the QR is shown.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COUNTDOWN_SOON_S, RESPONSE_QR_SIZE, ResponseQr } from "../../apps/wallet/src/gate/GateCheckIn.jsx";
import { fitQrSize, useFittedQrSize } from "../../apps/wallet/src/gate/qrFit.js";
import { useWakeLock } from "../../apps/wallet/src/gate/useWakeLock.js";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { colors } from "../../packages/ui/src/tokens.js";

afterEach(cleanup);

const CSS = readFileSync(resolve(__dirname, "../../apps/wallet/src/app.css"), "utf8");
const VECTORS = JSON.parse(readFileSync(resolve(__dirname, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const RESPONSE = VECTORS.valid[0].response;
const EXPIRES_MS = RESPONSE.expires_at * 1000;

function luminance(hex) {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** `fg` drawn at `alpha` over `bg`, as the browser composites an element with opacity. */
function over(fg, bg, alpha) {
  const mix = [1, 3, 5].map((i) =>
    Math.round(parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(bg.slice(i, i + 2), 16) * (1 - alpha)),
  );
  return `#${mix.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

describe("contrast on the ticket cards", () => {
  const INKS = { text: colors.text, muted: colors.textMuted, success: colors.success, danger: colors.danger, warning: colors.warning };

  it("keeps every ink at least 4.5:1 on cards and badges (WCAG AA), body text at 7:1", () => {
    for (const background of [colors.surface, colors.surfaceRaised]) {
      for (const [name, ink] of Object.entries(INKS)) {
        expect(contrast(ink, background), `${name} on ${background}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(colors.text, background)).toBeGreaterThanOrEqual(7);
      expect(contrast(colors.textMuted, background)).toBeGreaterThanOrEqual(7);
    }
  });

  it("dims no card: the old 0.7 opacity took the void badge below 4.5:1", () => {
    expect(contrast(over(colors.danger, colors.surface, 0.7), colors.surface)).toBeLessThan(4.5);
    expect(CSS).not.toMatch(/opacity\s*:/);
    expect(CSS).toMatch(/\.wallet__ticket--used,\s*\.wallet__ticket--void\s*\{\s*border-style: dashed;/);
  });

  it("sets no text smaller than 15 px", () => {
    const sizes = [...CSS.matchAll(/font-size:\s*([\d.]+)(rem|px)/g)].map(([, n, unit]) => Number(n) * (unit === "rem" ? 16 : 1));
    expect(sizes.length).toBeGreaterThan(5);
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(15);
  });

  it("gives full-strength text when the user asks for more contrast", () => {
    const block = CSS.slice(CSS.indexOf("@media (prefers-contrast: more)"));
    expect(block).toContain("--ct-color-text-muted: var(--ct-color-text)");
    expect(block).toContain("--ct-color-border: var(--ct-color-border-strong)");
  });
});

describe("the response QR at the gate", () => {
  it("is drawn at a whole number of pixels per module", () => {
    const modules = qrMatrix(JSON.stringify(RESPONSE)).length + 8; // quiet zone of 4 on each side
    expect(RESPONSE_QR_SIZE % modules).toBe(0);
    expect(RESPONSE_QR_SIZE / modules).toBeGreaterThanOrEqual(4);
  });

  it("sits on a white panel as wide as the screen allows", () => {
    render(<ResponseQr response={RESPONSE} now={() => EXPIRES_MS - 30_000} onDone={() => {}} onRescan={() => {}} wakeLock={null} />);
    const qr = screen.getByRole("img", { name: "Giriş yanıtı QR kodu" });
    expect(qr.getAttribute("width")).toBe(String(RESPONSE_QR_SIZE));
    expect(qr.closest(".wallet__qr--gate")).toBeTruthy();
    const panel = CSS.slice(CSS.indexOf(".wallet__qr--gate {"));
    expect(panel.slice(0, panel.indexOf("}"))).toContain("background: #ffffff");
    // The column it is measured in cannot grow with the QR (it overflowed a 390 px phone).
    expect(CSS).toMatch(/\.wallet__response \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(panel.slice(0, panel.indexOf("}"))).toContain("overflow: hidden");
    // No CSS scaling of the SVG: it would make the modules uneven again.
    const svgRule = CSS.slice(CSS.indexOf(".wallet__qr--gate .ct-qr {"));
    expect(svgRule.slice(0, svgRule.indexOf("}"))).not.toMatch(/[\s;{]width:/);
  });

  it("shows a large countdown that turns to the warning color near the end", () => {
    let clock = EXPIRES_MS - 30_000;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      render(<ResponseQr response={RESPONSE} now={() => clock} onDone={() => {}} onRescan={() => {}} wakeLock={null} />);
      const countdown = screen.getByText("Kalan süre: 30 sn");
      expect(countdown.className).toBe("wallet__countdown");
      clock = EXPIRES_MS - COUNTDOWN_SOON_S * 1000;
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.getByText(`Kalan süre: ${COUNTDOWN_SOON_S} sn`).className).toContain("wallet__countdown--soon");
    } finally {
      vi.useRealTimers();
    }
    expect(CSS).toMatch(/\.wallet__countdown \{[^}]*font-size: 1\.5rem/);
  });
});

describe("fitting the QR to whole device pixels", () => {
  const EXTENT = 101;

  it.each([
    // available CSS px, devicePixelRatio, expected CSS size
    [398, 1, 303], // the e2e wallet card: 3 px per module, not 3.94 uneven ones
    [404, 1, 404],
    [500, 1, 404], // never above the cap
    [398, 2, 353.5], // 7 device px per module
    [398, 2.625, 384.76190476190476], // Pixel 7: 10 device px per module
    [398, 3, 370.3333333333333],
    [150, 1, 202], // never below 2 px per module (CSS lets it shrink on tiny screens)
  ])("%s px at ratio %s -> %s px", (available, ratio, expected) => {
    const size = fitQrSize(available, EXTENT, { devicePixelRatio: ratio, max: 404 });
    expect(size).toBeCloseTo(expected, 9);
    const devicePerModule = (size * ratio) / EXTENT;
    expect(Math.abs(devicePerModule - Math.round(devicePerModule))).toBeLessThan(1e-9);
  });

  it("measures the panel without its padding and follows resizes", () => {
    let resize;
    const win = {
      devicePixelRatio: 1,
      getComputedStyle: () => ({ paddingLeft: "8px", paddingRight: "8px" }),
      ResizeObserver: class {
        constructor(callback) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    };
    const element = { clientWidth: 414 };
    const ref = { current: element };
    const { result } = renderHook(() => useFittedQrSize(ref, EXTENT, { fallback: 404, max: 404, win }));
    expect(result.current).toBe(303); // 414 - 16 = 398 -> 3 px per module
    element.clientWidth = 420;
    act(() => resize());
    expect(result.current).toBe(404); // 404 -> 4 px per module
  });

  it("keeps the fallback where there is no layout", () => {
    const ref = { current: { clientWidth: 0 } };
    const { result } = renderHook(() => useFittedQrSize(ref, EXTENT, { fallback: 404, win: {} }));
    expect(result.current).toBe(404);
  });
});

/** A fake navigator.wakeLock: `sentinels` are the locks handed out. */
function fakeWakeLock({ fail = false } = {}) {
  const sentinels = [];
  return {
    sentinels,
    request: vi.fn(async (type) => {
      if (fail) throw new DOMException("battery saver", "NotAllowedError");
      const sentinel = {
        type,
        released: false,
        release: vi.fn(async () => {
          sentinel.released = true;
        }),
      };
      sentinels.push(sentinel);
      return sentinel;
    }),
  };
}

function fakeDocument() {
  const doc = new EventTarget();
  doc.visibilityState = "visible";
  return doc;
}

describe("keeping the screen on", () => {
  it("takes a screen lock while the QR is shown and lets it go after", async () => {
    const wakeLock = fakeWakeLock();
    const doc = fakeDocument();
    const { result, rerender, unmount } = renderHook(({ active }) => useWakeLock(active, { wakeLock, doc }), {
      initialProps: { active: true },
    });
    await act(async () => {});
    expect(wakeLock.request).toHaveBeenCalledWith("screen");
    expect(result.current).toBe("on");
    rerender({ active: false });
    expect(wakeLock.sentinels[0].release).toHaveBeenCalled();
    expect(result.current).toBe("idle");
    unmount();
  });

  it("takes it again when the page comes back (browsers drop it when hidden)", async () => {
    const wakeLock = fakeWakeLock();
    const doc = fakeDocument();
    renderHook(() => useWakeLock(true, { wakeLock, doc }));
    await act(async () => {});
    // The browser releases the lock when the tab is hidden.
    doc.visibilityState = "hidden";
    wakeLock.sentinels[0].released = true;
    await act(async () => doc.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledTimes(1); // not while hidden
    doc.visibilityState = "visible";
    await act(async () => doc.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledTimes(2);
  });

  it("does not ask twice while it still holds the lock", async () => {
    const wakeLock = fakeWakeLock();
    const doc = fakeDocument();
    renderHook(() => useWakeLock(true, { wakeLock, doc }));
    await act(async () => {});
    await act(async () => doc.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledTimes(1);
  });

  it("reports a refused lock and browsers without the API", async () => {
    const doc = fakeDocument();
    const failing = fakeWakeLock({ fail: true });
    const refused = renderHook(() => useWakeLock(true, { wakeLock: failing, doc }));
    await act(async () => {});
    expect(refused.result.current).toBe("denied");
    const none = renderHook(() => useWakeLock(true, { wakeLock: undefined, doc }));
    expect(none.result.current).toBe("unsupported");
  });

  it("releases a lock that arrives after the QR is gone", async () => {
    let grant;
    const sentinel = { released: false, release: vi.fn(async () => {}) };
    const wakeLock = { request: vi.fn(() => new Promise((resolve) => (grant = resolve))) };
    const doc = fakeDocument();
    const { unmount } = renderHook(() => useWakeLock(true, { wakeLock, doc }));
    unmount();
    await act(async () => grant(sentinel));
    expect(sentinel.release).toHaveBeenCalled();
  });

  it("tells the guest the screen stays on, only when it does", async () => {
    const wakeLock = fakeWakeLock();
    render(<ResponseQr response={RESPONSE} now={() => EXPIRES_MS - 30_000} onDone={() => {}} onRescan={() => {}} wakeLock={wakeLock} />);
    await act(async () => {});
    expect(screen.getByText(/Ekran bu sırada kapanmaz\./)).toBeTruthy();
    cleanup();
    render(
      <ResponseQr
        response={RESPONSE}
        now={() => EXPIRES_MS - 30_000}
        onDone={() => {}}
        onRescan={() => {}}
        wakeLock={fakeWakeLock({ fail: true })}
      />,
    );
    await act(async () => {});
    expect(screen.queryByText(/kapanmaz/)).toBeNull();
    expect(screen.getByText(/ekran parlaklığını artırın/)).toBeTruthy();
  });
});
