// @vitest-environment jsdom
// GATE-04: challenge QR from /gate/challenge, wallet response QR to /gate/verify.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { ApiError, NetworkError, createGateApi } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { loadSettings } from "../../apps/gate-scanner/src/checkin/CheckIn.jsx";
import { REASON_TEXT, parseGateResponse } from "../../apps/gate-scanner/src/checkin/parseResponse.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };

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
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), map };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

describe("parseGateResponse", () => {
  it("accepts a response for the current challenge", () => {
    expect(parseGateResponse(JSON.stringify(RESPONSE), CHALLENGE)).toEqual({ ok: true, response: RESPONSE });
  });

  it.each([
    ["not_json", "hello"],
    ["not_response", "[1]"],
    ["not_response", JSON.stringify(CHALLENGE)],
    ["other_challenge", JSON.stringify({ ...RESPONSE, nonce: "00".repeat(32) })],
  ])("%s", (reason, text) => {
    expect(parseGateResponse(text, CHALLENGE)).toMatchObject({ ok: false, reason });
  });

  it("says which nonce and ticket an answer for another challenge carries", () => {
    const other = { ...RESPONSE, nonce: "00".repeat(32) };
    expect(parseGateResponse(JSON.stringify(other), CHALLENGE)).toEqual({
      ok: false,
      reason: "other_challenge",
      nonce: other.nonce,
      ticketId: RESPONSE.ticket_id,
    });
  });

  it("has Turkish text for every server and local reason", () => {
    const serverReasons = JSON.parse(
      readFileSync(resolve(here, "../../contracts/schemas/gate-response.schema.json"), "utf8"),
    ).$defs.GateVerifyResult.properties.reason.enum;
    for (const reason of [...serverReasons, "not_json", "not_response", "other_challenge"]) {
      expect(REASON_TEXT[reason]).toBeTruthy();
    }
  });
});

describe("createGateApi", () => {
  it("posts challenge requests and verify bodies to the contract paths", async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(201, CHALLENGE));
    const api = createGateApi({ fetch, baseUrl: "/api" });
    expect(await api.createChallenge(SETTINGS)).toEqual(CHALLENGE);
    expect(fetch.mock.calls[0][0]).toBe("/api/gate/challenge");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ event_id: "spring-fest-2027", gate_id: "north-1" });
    fetch.mockResolvedValue(jsonResponse(200, { result: "accepted", ticket_id: RESPONSE.ticket_id }));
    await api.verify(RESPONSE);
    expect(fetch.mock.calls[1][0]).toBe("/api/gate/verify");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(RESPONSE);
  });

  it("turns problem+json answers into ApiError", async () => {
    const problem = { type: "/problems/not-found", title: "Not found", status: 404, code: "not_found", detail: "No event" };
    const api = createGateApi({ fetch: vi.fn().mockResolvedValue(jsonResponse(404, problem)) });
    const error = await api.createChallenge(SETTINGS).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
    expect(error.problem).toEqual(problem);
  });

  it("wraps network failures and non-JSON bodies", async () => {
    const down = createGateApi({ fetch: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) });
    expect(await down.verify(RESPONSE).catch((e) => e)).toBeInstanceOf(NetworkError);
    const html = createGateApi({ fetch: vi.fn().mockResolvedValue({ ok: false, status: 502, text: async () => "<html>" }) });
    const error = await html.verify(RESPONSE).catch((e) => e);
    expect(error.status).toBe(502);
    expect(error.problem).toBeNull();
  });
});

describe("loadSettings", () => {
  it("reads valid saved settings only", () => {
    const key = "campus-tickets-gate-settings";
    expect(loadSettings(memoryStorage({ [key]: JSON.stringify(SETTINGS) }))).toEqual(SETTINGS);
    expect(loadSettings(memoryStorage({ [key]: JSON.stringify({ eventId: "a b", gateId: "g" }) }))).toBeNull();
    expect(loadSettings(memoryStorage({ [key]: "{" }))).toBeNull();
    expect(loadSettings(memoryStorage())).toBeNull();
  });
});

describe("check-in screen", () => {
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

  function fakeApi(overrides = {}) {
    return {
      createChallenge: vi.fn().mockResolvedValue(CHALLENGE),
      verify: vi.fn().mockResolvedValue({ result: "accepted", ticket_id: RESPONSE.ticket_id, first_checkin_at: "2027-05-14T18:00:05Z" }),
      ...overrides,
    };
  }

  const savedStorage = () => memoryStorage({ "campus-tickets-gate-settings": JSON.stringify(SETTINGS) });

  async function renderApp({ api = fakeApi(), storage = savedStorage(), frame = null } = {}) {
    const track = { stop: vi.fn(), onended: null };
    const stream = { getTracks: () => [track] };
    let currentFrame = frame;
    const utils = render(
      <App
        api={api}
        storage={storage}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => currentFrame, intervalMs: 100, cooldownMs: 10_000 }}
      />,
    );
    await act(async () => {});
    return { ...utils, api, storage, setFrame: (f) => (currentFrame = f) };
  }

  async function openCamera() {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
  }

  it("asks for event and gate first and remembers them", async () => {
    const storage = memoryStorage();
    const { api } = await renderApp({ storage });
    expect(api.createChallenge).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Etkinlik kimliği"), { target: { value: "bad id" } });
    fireEvent.change(screen.getByLabelText("Kapı adı"), { target: { value: "north-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(screen.getByText("Harf, rakam, - ve _ (en çok 64).")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Etkinlik kimliği"), { target: { value: "spring-fest-2027" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kaydet" })));
    expect(JSON.parse(storage.map.get("campus-tickets-gate-settings"))).toEqual(SETTINGS);
    expect(api.createChallenge).toHaveBeenCalledWith(SETTINGS);
  });

  it("shows the challenge as a QR with a countdown and renews it on expiry", async () => {
    const { api } = await renderApp();
    expect(screen.getByRole("img", { name: /Kapı QR kodu/ })).toBeTruthy();
    expect(screen.getByText("Kalan süre: 55 sn")).toBeTruthy();
    clock += 10_000;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("Kalan süre: 45 sn")).toBeTruthy();
    expect(api.createChallenge).toHaveBeenCalledTimes(1);
    clock = CHALLENGE.expires_at * 1000;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(api.createChallenge).toHaveBeenCalledTimes(2);
  });

  it("scans a real response QR, verifies it and renews the challenge", async () => {
    const { api, setFrame } = await renderApp();
    await openCamera();
    setFrame(toImageData(qrMatrix(JSON.stringify(RESPONSE))));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(api.verify).toHaveBeenCalledWith(RESPONSE);
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    expect(api.createChallenge).toHaveBeenCalledTimes(2);
  });

  it("explains a rejection, with the first entry time for reused tickets", async () => {
    const api = fakeApi({
      verify: vi.fn().mockResolvedValue({
        result: "rejected",
        ticket_id: RESPONSE.ticket_id,
        reason: "already_used",
        first_checkin_at: "2027-05-14T15:04:00Z",
      }),
    });
    const { setFrame } = await renderApp({ api });
    await openCamera();
    setFrame(toImageData(qrMatrix(JSON.stringify(RESPONSE))));
    await act(() => vi.advanceTimersByTimeAsync(100));
    const alert = screen.getAllByRole("alert").find((el) => el.textContent.includes("reddedildi"));
    expect(alert.textContent).toContain(REASON_TEXT.already_used);
    expect(alert.textContent).toMatch(/İlk giriş: \d{2}:\d{2}/);
  });

  it("rejects responses for another challenge without asking the server", async () => {
    const { api, setFrame } = await renderApp();
    await openCamera();
    setFrame(toImageData(qrMatrix(JSON.stringify({ ...RESPONSE, nonce: "00".repeat(32) }))));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(api.verify).not.toHaveBeenCalled();
    expect(screen.getByText(REASON_TEXT.other_challenge)).toBeTruthy();
  });

  it("reports an unreachable server when verifying", async () => {
    const api = fakeApi({ verify: vi.fn().mockRejectedValue(new NetworkError(new Error("x"))) });
    const { setFrame } = await renderApp({ api });
    await openCamera();
    setFrame(toImageData(qrMatrix(JSON.stringify(RESPONSE))));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.getByText("Doğrulanamadı.")).toBeTruthy();
  });

  it("tells the operator when the event does not exist", async () => {
    const api = fakeApi({ createChallenge: vi.fn().mockRejectedValue(new ApiError(404, null)) });
    await renderApp({ api });
    expect(screen.getByText(/Etkinlik bulunamadı/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ayarlar" }));
    expect(screen.getByLabelText("Etkinlik kimliği").value).toBe("spring-fest-2027");
  });
});
