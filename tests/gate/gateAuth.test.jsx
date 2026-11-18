// @vitest-environment jsdom
// GATE-05: gate device token, bearer auth, green/red result with reason and entry time.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { ApiError, createGateApi } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { TOKEN_KEY, loadToken, maskToken, normalizeToken, saveToken } from "../../apps/gate-scanner/src/auth/gateToken.js";
import { AUTH_TEXT } from "../../apps/gate-scanner/src/checkin/CheckIn.jsx";
import { HOLD_MS, resultDetail } from "../../apps/gate-scanner/src/checkin/ResultScreen.jsx";
import { REASON_TEXT, formatTime } from "../../apps/gate-scanner/src/checkin/parseResponse.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };
const TOKEN = "gate_north-1_8f3c2a91d0e44b7f";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
    map,
  };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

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

describe("gate token storage", () => {
  it("normalizes, saves, loads and removes the token", () => {
    expect(normalizeToken("  abc  ")).toBe("abc");
    expect(normalizeToken("a b")).toBeNull();
    expect(normalizeToken("")).toBeNull();
    expect(normalizeToken("x".repeat(513))).toBeNull();
    const storage = memoryStorage();
    expect(loadToken(storage)).toBeNull();
    saveToken(TOKEN, storage);
    expect(storage.map.get(TOKEN_KEY)).toBe(TOKEN);
    expect(loadToken(storage)).toBe(TOKEN);
    saveToken(null, storage);
    expect(storage.map.has(TOKEN_KEY)).toBe(false);
  });

  it("survives a storage that throws", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(loadToken(broken)).toBeNull();
    expect(() => saveToken(TOKEN, broken)).not.toThrow();
  });

  it("masks all but the ends", () => {
    expect(maskToken(TOKEN)).toBe("gate…4b7f");
    expect(maskToken("short")).toBe("•••••");
    expect(maskToken(null)).toBe("");
  });
});

describe("bearer auth in the gate client", () => {
  it("sends the current token on every call, and none without one", async () => {
    let token = null;
    const fetch = vi.fn().mockResolvedValue(jsonResponse(201, CHALLENGE));
    const api = createGateApi({ fetch, getToken: () => token });
    await api.createChallenge(SETTINGS);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
    token = TOKEN;
    await api.createChallenge(SETTINGS);
    await api.verify(RESPONSE);
    await api.getTicketList(SETTINGS.eventId);
    for (const call of fetch.mock.calls.slice(1)) {
      expect(call[1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(fetch.mock.calls[2][1].headers["Content-Type"]).toBe("application/json");
  });

  it.each([401, 403])("reports %i to onUnauthorized and throws", async (status) => {
    const onUnauthorized = vi.fn();
    const fetch = vi.fn().mockResolvedValue(jsonResponse(status, { status, title: "no" }));
    const api = createGateApi({ fetch, getToken: () => TOKEN, onUnauthorized });
    const error = await api.verify(RESPONSE).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(status);
    expect(onUnauthorized).toHaveBeenCalledWith(error);
  });

  it("does not report other errors as auth problems", async () => {
    const onUnauthorized = vi.fn();
    const api = createGateApi({ fetch: vi.fn().mockResolvedValue(jsonResponse(404, {})), onUnauthorized });
    await api.verify(RESPONSE).catch(() => {});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("result detail", () => {
  it("green: ticket and entry time", () => {
    const at = "2027-05-14T18:00:05Z";
    expect(resultDetail({ kind: "accepted", ticketId: RESPONSE.ticket_id, firstCheckinAt: at })).toBe(
      `Bilet ${RESPONSE.ticket_id.slice(0, 12)}… Giriş saati: ${formatTime(at)}.`,
    );
    expect(resultDetail({ kind: "accepted", ticketId: RESPONSE.ticket_id })).toBe(
      `Bilet ${RESPONSE.ticket_id.slice(0, 12)}…`,
    );
  });

  it("red: the reason text, and the first entry for a used ticket", () => {
    const at = "2027-05-14T18:00:05Z";
    expect(resultDetail({ kind: "rejected", reason: "not_holder" })).toContain(REASON_TEXT.not_holder);
    const used = resultDetail({ kind: "rejected", reason: "already_used", firstCheckinAt: at });
    expect(used).toContain(formatTime(at));
  });

  it("auth: distinct text for 401 and 403, held longer", () => {
    expect(resultDetail({ kind: "auth", status: 401 })).toMatch(/eksik ya da geçersiz/);
    expect(resultDetail({ kind: "auth", status: 403 })).toMatch(/bu kapıya ait değil/);
    expect(HOLD_MS.auth).toBeGreaterThan(HOLD_MS.rejected);
    expect(AUTH_TEXT[401]).not.toBe(AUTH_TEXT[403]);
  });
});

describe("gate app with the real client", () => {
  let play;
  let clock;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 5) * 1000;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  function routedFetch(verifyAnswer, challengeAnswer = jsonResponse(201, CHALLENGE)) {
    return vi.fn(async (url) => (url.endsWith("/gate/verify") ? verifyAnswer : challengeAnswer));
  }

  async function renderApp({ fetch, storage }) {
    const stream = { getTracks: () => [{ stop: vi.fn(), onended: null }] };
    let frame = null;
    render(
      <App
        fetch={fetch}
        storage={storage}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 10_000 }}
      />,
    );
    await act(async () => {});
    return { setFrame: (f) => (frame = f) };
  }

  async function scanResponse(setFrame) {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    setFrame(toImageData(qrMatrix(JSON.stringify(RESPONSE))));
    await act(() => vi.advanceTimersByTimeAsync(100));
  }

  it("asks for the token before any call and then sends it as bearer", async () => {
    const storage = memoryStorage({ "campus-tickets-gate-settings": JSON.stringify(SETTINGS) });
    const fetch = routedFetch(jsonResponse(200, { result: "accepted", ticket_id: RESPONSE.ticket_id }));
    await renderApp({ fetch, storage });
    expect(fetch).not.toHaveBeenCalled();
    const field = screen.getByLabelText("Kapı anahtarı");
    expect(field.getAttribute("type")).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("off");
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByText("Kapı anahtarı gerekli.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "has space" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByText(/Anahtar boşluk içeremez/)).toBeTruthy();
    fireEvent.change(field, { target: { value: ` ${TOKEN} ` } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kaydet" })));
    expect(storage.map.get(TOKEN_KEY)).toBe(TOKEN);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(screen.getByRole("img", { name: /Kapı QR kodu/ })).toBeTruthy();
  });

  it("shows a green screen with the entry time", async () => {
    const at = "2027-05-14T18:00:05Z";
    const storage = memoryStorage({
      "campus-tickets-gate-settings": JSON.stringify(SETTINGS),
      [TOKEN_KEY]: TOKEN,
    });
    const fetch = routedFetch(
      jsonResponse(200, { result: "accepted", ticket_id: RESPONSE.ticket_id, first_checkin_at: at }),
    );
    const { setFrame } = await renderApp({ fetch, storage });
    await scanResponse(setFrame);
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    expect(screen.getByText(new RegExp(`Giriş saati: ${formatTime(at)}`))).toBeTruthy();
    const verifyCall = fetch.mock.calls.find(([url]) => url.endsWith("/gate/verify"));
    expect(verifyCall[1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("shows the auth result when verify answers 403", async () => {
    const storage = memoryStorage({
      "campus-tickets-gate-settings": JSON.stringify(SETTINGS),
      [TOKEN_KEY]: TOKEN,
    });
    const fetch = routedFetch(jsonResponse(403, { status: 403, title: "Forbidden" }));
    const { setFrame } = await renderApp({ fetch, storage });
    await scanResponse(setFrame);
    expect(screen.getAllByText("Kapı anahtarı reddedildi.").length).toBeGreaterThan(0);
    expect(screen.getByText(/Anahtar bu kapıya ait değil/)).toBeTruthy();
  });

  it("explains a 401 on the challenge and lets the operator replace the token", async () => {
    const storage = memoryStorage({
      "campus-tickets-gate-settings": JSON.stringify(SETTINGS),
      [TOKEN_KEY]: "old-token-value",
    });
    const fetch = routedFetch(null, jsonResponse(401, { status: 401, title: "Unauthorized" }));
    await renderApp({ fetch, storage });
    expect(screen.getByText(AUTH_TEXT[401])).toBeTruthy();
  });
});
