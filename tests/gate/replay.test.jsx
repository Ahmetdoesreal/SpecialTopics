// @vitest-environment jsdom
// GATE-13: used ticket, a repeated nonce and an expired challenge at the gate.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { NetworkError } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import {
  HISTORY_LIMIT,
  challengeExpired,
  markAnswered,
  rememberChallenge,
  staleReason,
} from "../../apps/gate-scanner/src/checkin/challengeHistory.js";
import { REASON_TEXT } from "../../apps/gate-scanner/src/checkin/parseResponse.js";
import { REPEAT_WINDOW_MS } from "../../apps/gate-scanner/src/checkin/scanMode.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const NEXT = { ...CHALLENGE, nonce: "11".repeat(32), issued_at: CHALLENGE.issued_at + 20, expires_at: CHALLENGE.expires_at + 120 };
const LATER = { ...NEXT, nonce: "22".repeat(32) };
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };
const ACCEPTED = { result: "accepted", ticket_id: RESPONSE.ticket_id, first_checkin_at: "2027-05-14T18:00:05Z" };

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

describe("challenge history", () => {
  const now = (CHALLENGE.issued_at + 5) * 1000;

  it("remembers each nonce once and only the latest ones", () => {
    let history = rememberChallenge([], CHALLENGE);
    expect(rememberChallenge(history, CHALLENGE)).toBe(history);
    expect(rememberChallenge(history, null)).toBe(history);
    for (let i = 0; i < HISTORY_LIMIT + 3; i += 1) {
      history = rememberChallenge(history, { nonce: `n${i}`, expires_at: 0 });
    }
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history.some((e) => e.nonce === CHALLENGE.nonce)).toBe(false);
  });

  it("tells a replayed answer from an expired QR and from someone else's", () => {
    const history = markAnswered(rememberChallenge(rememberChallenge([], CHALLENGE), NEXT), CHALLENGE.nonce);
    expect(staleReason(history, CHALLENGE.nonce, now)).toBe("nonce_reused");
    expect(staleReason(history, NEXT.nonce, now)).toBe("other_challenge"); // replaced early
    expect(staleReason(history, NEXT.nonce, (NEXT.expires_at + 1) * 1000)).toBe("challenge_expired");
    expect(staleReason(history, "33".repeat(32), now)).toBe("other_challenge");
  });

  it("knows when a challenge has run out", () => {
    expect(challengeExpired(CHALLENGE, CHALLENGE.expires_at * 1000)).toBe(false);
    expect(challengeExpired(CHALLENGE, CHALLENGE.expires_at * 1000 + 1)).toBe(true);
    expect(challengeExpired(null, now)).toBe(false);
  });
});

describe("gate scenarios", () => {
  let play;
  let clock;
  beforeEach(() => {
    // Date too: the gate ignores the same QR text for REPEAT_WINDOW_MS of wall time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 5) * 1000;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  function storage() {
    const map = new Map([["campus-tickets-gate-settings", JSON.stringify(SETTINGS)]]);
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  }

  async function station(api) {
    const stream = { getTracks: () => [{ stop: vi.fn(), onended: null }] };
    let frame = null;
    render(
      <App
        api={api}
        storage={storage()}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 1000 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    return {
      /** Hold `response` up to the camera, then take it away again. */
      async show(response) {
        frame = toImageData(qrMatrix(JSON.stringify(response)));
        await act(() => vi.advanceTimersByTimeAsync(100));
        frame = null;
        const alert = screen.getAllByRole("alert").find((el) => el.dataset.kind);
        const verdict = { kind: alert.dataset.kind, text: alert.textContent };
        fireEvent.click(within(alert).getByRole("button"));
        await act(() => vi.advanceTimersByTimeAsync(REPEAT_WINDOW_MS + 1000)); // past the repeat filter
        return verdict;
      },
    };
  }

  it("a screenshot of an answer that let someone in is refused without asking the server", async () => {
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValue(NEXT),
      verify: vi.fn().mockResolvedValue(ACCEPTED),
    };
    const gate = await station(api);
    expect((await gate.show(RESPONSE)).kind).toBe("accepted");
    const copy = await gate.show(RESPONSE);
    expect(copy.kind).toBe("rejected");
    expect(copy.text).toContain("Giriş reddedildi.");
    expect(copy.text).toContain(REASON_TEXT.nonce_reused);
    expect(api.verify).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("entry-count").textContent).toMatch(/1/);
  });

  it("an answer whose verdict was lost is not sent again: the server already burned its nonce", async () => {
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValue(NEXT),
      verify: vi.fn().mockRejectedValue(new NetworkError(new Error("timeout"))),
    };
    const gate = await station(api);
    expect((await gate.show(RESPONSE)).kind).toBe("error");
    const again = await gate.show(RESPONSE);
    expect(again.text).toContain(REASON_TEXT.nonce_reused);
    expect(api.verify).toHaveBeenCalledTimes(1);
  });

  it("an answer for a QR that ran out is refused as expired and the QR renewed", async () => {
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValue(NEXT),
      verify: vi.fn(),
    };
    const gate = await station(api);
    clock = (CHALLENGE.expires_at + 1) * 1000; // the holder waited too long
    await act(() => vi.advanceTimersByTimeAsync(1000)); // the gate renews its QR
    expect(api.createChallenge).toHaveBeenCalledTimes(2);
    const late = await gate.show(RESPONSE);
    expect(late.kind).toBe("local");
    expect(late.text).toContain(REASON_TEXT.challenge_expired);
    expect(api.verify).not.toHaveBeenCalled();
  });

  it("an answer scanned in the second its QR runs out is not sent either", async () => {
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValue(NEXT),
      verify: vi.fn(),
    };
    const gate = await station(api);
    clock = CHALLENGE.expires_at * 1000 + 500; // before the gate's next tick
    const late = await gate.show(RESPONSE);
    expect(late.text).toContain(REASON_TEXT.challenge_expired);
    expect(api.verify).not.toHaveBeenCalled();
    expect(api.createChallenge).toHaveBeenCalledTimes(2);
  });

  it("an answer for another gate's QR still reads as an old QR", async () => {
    const api = { createChallenge: vi.fn().mockResolvedValue(CHALLENGE), verify: vi.fn() };
    const gate = await station(api);
    const other = await gate.show({ ...RESPONSE, nonce: "44".repeat(32) });
    expect(other.text).toContain(REASON_TEXT.other_challenge);
    expect(api.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["nonce_reused", {}],
    ["challenge_expired", {}],
    ["already_used", { first_checkin_at: "2027-05-14T18:00:05Z" }],
  ])("the server's %s refusal is shown as a refused entry", async (reason, extra) => {
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValue(LATER),
      verify: vi.fn().mockResolvedValue({ result: "rejected", ticket_id: RESPONSE.ticket_id, reason, ...extra }),
    };
    const gate = await station(api);
    const verdict = await gate.show(RESPONSE);
    expect(verdict.kind).toBe("rejected");
    expect(verdict.text).toContain(REASON_TEXT[reason]);
    if (reason === "already_used") expect(verdict.text).toMatch(/İlk giriş: \d{2}:\d{2}\./);
    expect(api.createChallenge).toHaveBeenCalledTimes(2); // a fresh nonce for the next person
  });

  it("a used ticket with a fresh, valid answer is refused with its first entry time", async () => {
    const second = { ...RESPONSE, nonce: NEXT.nonce, issued_at: NEXT.issued_at, expires_at: NEXT.expires_at };
    const api = {
      createChallenge: vi.fn().mockResolvedValueOnce(CHALLENGE).mockResolvedValueOnce(NEXT).mockResolvedValue(LATER),
      verify: vi
        .fn()
        .mockResolvedValueOnce(ACCEPTED)
        .mockResolvedValueOnce({ ...ACCEPTED, result: "rejected", reason: "already_used" }),
    };
    const gate = await station(api);
    expect((await gate.show(RESPONSE)).kind).toBe("accepted");
    const used = await gate.show(second);
    expect(used.kind).toBe("rejected");
    expect(used.text).toContain(REASON_TEXT.already_used);
    expect(api.verify).toHaveBeenCalledTimes(2);
  });
});
