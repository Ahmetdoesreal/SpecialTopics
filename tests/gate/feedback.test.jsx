// @vitest-environment jsdom
// GATE-10: full-screen verdict, sound and vibration feedback.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { HOLD_MS, ResultScreen, resultDetail } from "../../apps/gate-scanner/src/checkin/ResultScreen.jsx";
import { REASON_TEXT } from "../../apps/gate-scanner/src/checkin/parseResponse.js";
import {
  PATTERNS,
  createFeedback,
  feedbackKind,
} from "../../apps/gate-scanner/src/feedback/feedback.js";
import { loadFeedbackSettings } from "../../apps/gate-scanner/src/feedback/useFeedback.js";

const TICKET = `${"ab".repeat(32)}:7`;
const FEEDBACK_KEY = "campus-tickets-gate-feedback";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), map };
}

/** Records the tones a feedback player schedules. */
class FakeAudioContext {
  static instances = [];

  constructor() {
    this.state = "suspended";
    this.currentTime = 10;
    this.destination = {};
    this.tones = [];
    this.resume = vi.fn(async () => {
      this.state = "running";
    });
    this.close = vi.fn();
    FakeAudioContext.instances.push(this);
  }

  createOscillator() {
    const tone = { type: "sine", frequency: null, start: null, stop: null };
    this.tones.push(tone);
    return {
      set type(value) {
        tone.type = value;
      },
      frequency: { setValueAtTime: (value) => (tone.frequency = value) },
      connect: () => {},
      start: (at) => (tone.start = at),
      stop: (at) => (tone.stop = at),
    };
  }

  createGain() {
    const ramp = () => {};
    return {
      gain: { setValueAtTime: ramp, exponentialRampToValueAtTime: ramp },
      connect: () => {},
    };
  }
}

beforeEach(() => {
  FakeAudioContext.instances = [];
});
afterEach(cleanup);

// --- Feedback player ------------------------------------------------------------------

describe("feedback", () => {
  it.each([
    [{ kind: "accepted" }, "accepted"],
    [{ kind: "rejected", reason: "already_used" }, "rejected"],
    [{ kind: "local", reason: "not_json" }, "error"],
    [{ kind: "error" }, "error"],
    [null, null],
  ])("kind of %j is %s", (result, kind) => {
    expect(feedbackKind(result)).toBe(kind);
  });

  it("plays two rising beeps and a short buzz for an accepted ticket", () => {
    const vibrate = vi.fn(() => true);
    const player = createFeedback({ AudioContextClass: FakeAudioContext, vibrate });
    expect(player.play("accepted")).toEqual({ sound: true, vibration: true });
    const [ctx] = FakeAudioContext.instances;
    expect(ctx.tones.map((t) => t.frequency)).toEqual([880, 1320]);
    const [first, second] = ctx.tones;
    expect(first.start).toBe(10);
    expect(second.start).toBeGreaterThan(first.stop - 0.02); // one after the other
    expect(vibrate).toHaveBeenCalledWith([80]);
  });

  it("sounds clearly different for a rejection and for an error", () => {
    const vibrate = vi.fn(() => true);
    const player = createFeedback({ AudioContextClass: FakeAudioContext, vibrate });
    player.play("rejected");
    player.play("error");
    const [ctx] = FakeAudioContext.instances; // one context, reused
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(ctx.tones[0]).toMatchObject({ frequency: 196, type: "square" });
    expect(ctx.tones.slice(1).map((t) => t.frequency)).toEqual([523, 523, 523]);
    expect(vibrate.mock.calls).toEqual([[PATTERNS.rejected.vibrate], [PATTERNS.error.vibrate]]);
    // Long rejection buzz, short error buzzes: told apart without looking.
    expect(Math.max(...PATTERNS.rejected.vibrate)).toBeGreaterThan(Math.max(...PATTERNS.error.vibrate) * 3);
  });

  it("respects the operator's choice", () => {
    const vibrate = vi.fn(() => true);
    const player = createFeedback({ AudioContextClass: FakeAudioContext, vibrate });
    expect(player.play("accepted", { sound: false, vibration: false })).toEqual({ sound: false, vibration: false });
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("works without Web Audio or vibration support", () => {
    const player = createFeedback({ AudioContextClass: undefined, vibrate: undefined });
    expect(player.play("rejected")).toEqual({ sound: false, vibration: false });
    const throwing = createFeedback({
      AudioContextClass: class {
        constructor() {
          throw new Error("blocked");
        }
      },
      vibrate: () => {
        throw new Error("no");
      },
    });
    expect(throwing.play("error")).toEqual({ sound: false, vibration: false });
    // The browser refuses vibration (e.g. no user activation yet).
    expect(createFeedback({ vibrate: () => false, AudioContextClass: undefined }).play("error").vibration).toBe(false);
  });

  it("unlock resumes a suspended context; close releases it", async () => {
    const player = createFeedback({ AudioContextClass: FakeAudioContext });
    player.unlock();
    const [ctx] = FakeAudioContext.instances;
    expect(ctx.resume).toHaveBeenCalled();
    player.close();
    expect(ctx.close).toHaveBeenCalled();
  });

  it("refuses unknown kinds", () => {
    expect(() => createFeedback({ AudioContextClass: undefined }).play("maybe")).toThrow(/unknown/);
  });

  it("loads saved settings, falling back to on/on", () => {
    expect(loadFeedbackSettings(memoryStorage())).toEqual({ sound: true, vibration: true });
    expect(loadFeedbackSettings(memoryStorage({ [FEEDBACK_KEY]: "{oops" }))).toEqual({ sound: true, vibration: true });
    expect(loadFeedbackSettings(memoryStorage({ [FEEDBACK_KEY]: '{"sound":"no","vibration":true}' }))).toEqual({
      sound: true,
      vibration: true,
    });
    expect(
      loadFeedbackSettings(memoryStorage({ [FEEDBACK_KEY]: '{"sound":false,"vibration":true}' })),
    ).toEqual({ sound: false, vibration: true });
  });
});

// --- Result screen -------------------------------------------------------------------------

describe("ResultScreen", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it.each([
    [{ kind: "accepted", ticketId: TICKET }, "accepted", "lucide-check", "Giriş onaylandı", "Bilet abababababab…"],
    [{ kind: "rejected", reason: "not_holder" }, "rejected", "lucide-x", "Giriş reddedildi", REASON_TEXT.not_holder],
    [{ kind: "local", reason: "not_json" }, "warning", "lucide-scan-line", "Okunamadı", REASON_TEXT.not_json],
    [{ kind: "error" }, "warning", "lucide-triangle-alert", "Doğrulanamadı", "Sunucuya ulaşılamadı. Tekrar okutun."],
  ])("%j: colour, symbol and words agree", (result, tone, icon, title, detail) => {
    render(<ResultScreen result={result} onDismiss={() => {}} />);
    const alert = screen.getByRole("alert");
    expect(alert.className).toContain(`gate-result--${tone}`);
    // GATE-15: a lucide mark per verdict instead of a text glyph.
    expect(alert.querySelector(".gate-result__icon").getAttribute("class")).toContain(icon);
    expect(alert.querySelector(".gate-result__icon").getAttribute("aria-hidden")).toBe("true");
    expect(alert.querySelector(".gate-result__title").textContent).toBe(title);
    expect(alert.querySelector(".gate-result__detail").textContent).toBe(detail);
  });

  it("shows when a reused ticket first entered", () => {
    const text = resultDetail({ kind: "rejected", reason: "already_used", firstCheckinAt: "2027-05-14T15:04:00Z" });
    expect(text).toMatch(new RegExp(`^${REASON_TEXT.already_used} İlk giriş: \\d{2}:\\d{2}\\.$`));
    expect(resultDetail({ kind: "rejected", reason: "brand_new" })).toBe("brand_new");
  });

  it("closes itself after the hold time, rejections staying longer", async () => {
    const onDismiss = vi.fn();
    const { rerender } = render(<ResultScreen result={{ kind: "accepted", ticketId: TICKET }} onDismiss={onDismiss} />);
    expect(document.activeElement.textContent).toBe("Devam"); // ready for Enter/Space
    await act(() => vi.advanceTimersByTimeAsync(HOLD_MS.accepted - 1));
    expect(onDismiss).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(HOLD_MS.rejected).toBeGreaterThan(HOLD_MS.accepted);
    rerender(<ResultScreen result={{ kind: "rejected", reason: "bad_signature" }} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "Devam" }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it("renders nothing without a result", () => {
    const { container } = render(<ResultScreen result={null} onDismiss={() => {}} />);
    expect(container.innerHTML).toBe("");
  });
});

// --- At the station ---------------------------------------------------------------------------

describe("station feedback", () => {
  let play;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });
  afterEach(() => {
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

  async function station({ verify, storage }) {
    const player = { unlock: vi.fn(), play: vi.fn(() => ({ sound: true, vibration: true })), close: vi.fn() };
    let frame = null;
    const stream = { getTracks: () => [{ stop: vi.fn() }] };
    render(
      <App
        api={{ createChallenge: vi.fn().mockResolvedValue(CHALLENGE), verify }}
        storage={storage}
        now={() => (CHALLENGE.issued_at + 5) * 1000}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, decode: (text) => text, intervalMs: 100, cooldownMs: 10_000 }}
        feedbackFactory={() => player}
        holdMs={{ accepted: 1000, rejected: 2000, local: 1000, error: 1000 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    const scan = async (text) => {
      frame = text;
      await act(() => vi.advanceTimersByTimeAsync(100));
    };
    return { player, scan };
  }

  const response = (extra = {}) =>
    JSON.stringify({
      v: 1,
      type: "gate-response",
      ticket_id: TICKET,
      nonce: CHALLENGE.nonce,
      event_id: CHALLENGE.event_id,
      gate_id: CHALLENGE.gate_id,
      expires_at: CHALLENGE.expires_at,
      pubkey: "02" + "33".repeat(32),
      sig: "44".repeat(64),
      ...extra,
    });

  // Other notices on the page are alerts too; the verdict is the full-screen one.
  const verdict = () => document.querySelector(".gate-result");

  const settings = () =>
    memoryStorage({ "campus-tickets-gate-settings": JSON.stringify({ eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id }) });

  it("plays the verdict's feedback and shows it full screen until it times out", async () => {
    const verify = vi.fn().mockResolvedValue({ result: "accepted", ticket_id: TICKET });
    const { player, scan } = await station({ verify, storage: settings() });
    await scan(response());
    expect(verify).toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledWith("accepted", { sound: true, vibration: true });
    expect(verdict().dataset.kind).toBe("accepted");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(verdict()).toBeNull();
  });

  it("rejections and unreadable codes get their own feedback", async () => {
    const verify = vi.fn().mockResolvedValue({ result: "rejected", ticket_id: TICKET, reason: "already_used" });
    const { player, scan } = await station({ verify, storage: settings() });
    await scan(response());
    expect(player.play).toHaveBeenLastCalledWith("rejected", expect.anything());
    await scan("not a ticket");
    expect(player.play).toHaveBeenLastCalledWith("error", expect.anything());
    expect(verdict().dataset.kind).toBe("local");
  });

  it("sound and vibration can be switched off, and the choice is remembered", async () => {
    const storage = settings();
    const verify = vi.fn().mockResolvedValue({ result: "accepted", ticket_id: TICKET });
    const { player, scan } = await station({ verify, storage });
    fireEvent.click(screen.getByRole("button", { name: "Ses açık" }));
    fireEvent.click(screen.getByRole("button", { name: "Titreşim açık" }));
    expect(screen.getByRole("button", { name: "Ses kapalı" }).getAttribute("aria-pressed")).toBe("false");
    expect(JSON.parse(storage.map.get(FEEDBACK_KEY))).toEqual({ sound: false, vibration: false });
    expect(player.unlock).toHaveBeenCalled();
    await scan(response());
    expect(player.play).toHaveBeenCalledWith("accepted", { sound: false, vibration: false });
  });

  it("the first tap at the station unlocks audio", async () => {
    const verify = vi.fn();
    const { player } = await station({ verify, storage: settings() });
    player.unlock.mockClear();
    fireEvent.pointerDown(screen.getByText("Kalan süre: 55 sn"));
    expect(player.unlock).toHaveBeenCalledTimes(1);
  });
});
