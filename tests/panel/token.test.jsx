// @vitest-environment jsdom
// PANEL-02: the organizer token is entered once per tab and sent to the real API.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import {
  defaultApiUrl,
  loadToken,
  maskToken,
  normalizeToken,
  saveToken,
  TOKEN_KEY,
} from "../../apps/organizer-panel/src/auth/organizerToken.js";

let previousTz;
beforeAll(() => {
  previousTz = process.env.TZ;
  process.env.TZ = "Europe/Istanbul";
});
afterAll(() => {
  process.env.TZ = previousTz;
});
afterEach(cleanup);

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  };
}

describe("organizer token helpers", () => {
  it("normalizes, masks and stores the token", () => {
    expect(normalizeToken("  abc123  ")).toBe("abc123");
    expect(normalizeToken("two words")).toBeNull();
    expect(normalizeToken("")).toBeNull();
    expect(normalizeToken("x".repeat(513))).toBeNull();
    expect(maskToken("abcdef123456")).toBe("…3456");
    const storage = memoryStorage();
    saveToken("secret", storage);
    expect(storage.data.get(TOKEN_KEY)).toBe("secret");
    expect(loadToken(storage)).toBe("secret");
    saveToken(null, storage);
    expect(loadToken(storage)).toBeNull();
  });

  it("survives storage that throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadToken(broken)).toBeNull();
    expect(() => saveToken("x", broken)).not.toThrow();
  });

  it("reads the API location from the environment", () => {
    expect(defaultApiUrl({})).toBe("/api");
    expect(defaultApiUrl({ VITE_CAMPUS_TICKETS_API: " http://api.test " })).toBe("http://api.test");
    expect(defaultApiUrl({ VITE_CAMPUS_TICKETS_API: "mock" })).toBe("mock");
  });
});

/** A tiny services/api: GET /events is public, POST /events needs `organizer-secret`. */
function fakeApi() {
  const events = [];
  const requests = [];
  const fetch = async (url, init = {}) => {
    const path = new URL(url, "http://panel.test").pathname;
    requests.push({ path, method: init.method, auth: init.headers?.Authorization });
    const reply = (status, body) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/api/events" && init.method === "GET") return reply(200, events);
    if (path === "/api/events" && init.method === "POST") {
      if (init.headers.Authorization !== "Bearer organizer-secret") {
        return reply(401, { type: "/problems/unauthorized", title: "Unauthorized", status: 401, code: "unauthorized" });
      }
      const event = { ...JSON.parse(init.body), id: "bahar", status: "draft", max_transfers: 3, mint_txid: null };
      events.push(event);
      return reply(201, event);
    }
    return reply(404, { type: "/problems/not-found", title: "Not found", status: 404, code: "not_found" });
  };
  return { fetch, requests, events };
}

const field = (label) => screen.getByLabelText(label, { exact: false });
const type = (label, value) => fireEvent.change(field(label), { target: { value } });
// The card is titled the same; the input is the one to type into.
const typeToken = (value) =>
  fireEvent.change(screen.getByLabelText("Organizatör anahtarı", { selector: "input" }), { target: { value } });

function fillEvent() {
  type("Etkinlik adı", "Bahar Şenliği");
  type("Başlangıç", "2027-05-14T18:00");
  type("Bitiş", "2027-05-14T23:00");
  type("Kapasite", "300");
  type("Fiyat", "250");
  type("Yeniden satış üst sınırı", "250");
}

describe("App with the real API", () => {
  it("asks for the token, sends it as a bearer token and remembers it for the tab", async () => {
    const server = fakeApi();
    const storage = memoryStorage();
    render(<App apiUrl="/api" fetch={server.fetch} storage={storage} />);
    await act(async () => {});
    expect(screen.getByText("Organizatör anahtarı gerekli.")).toBeTruthy();
    const read = (path) => server.requests.find((r) => r.path === path);
    expect(read("/api/events")).toMatchObject({ method: "GET", auth: undefined });
    // PANEL-16: the network card reads the public chain status without the token.
    expect(read("/api/chain/status")).toMatchObject({ method: "GET", auth: undefined });

    typeToken(" organizer-secret ");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Anahtarı kaydet" })));
    expect(storage.data.get(TOKEN_KEY)).toBe("organizer-secret");
    expect(screen.getByText("…cret")).toBeTruthy();

    fillEvent();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Etkinliği oluştur" })));
    const post = server.requests.find((r) => r.method === "POST");
    expect(post.auth).toBe("Bearer organizer-secret");
    expect(screen.getByText("Etkinlik oluşturuldu.")).toBeTruthy();
  });

  it("shows a rejected token after a 401 and lets the organizer replace it", async () => {
    const server = fakeApi();
    const storage = memoryStorage({ [TOKEN_KEY]: "old-token" });
    render(<App apiUrl="/api" fetch={server.fetch} storage={storage} />);
    await act(async () => {});
    fillEvent();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Etkinliği oluştur" })));
    expect(screen.getByText("Anahtar reddedildi.")).toBeTruthy();
    expect(screen.getByText(/Organizatör anahtarı eksik ya da geçersiz/)).toBeTruthy();
    expect(field("Etkinlik adı").value).toBe("Bahar Şenliği"); // input kept

    typeToken("organizer-secret");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Anahtarı kaydet" })));
    expect(screen.queryByText("Anahtar reddedildi.")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Etkinliği oluştur" })));
    expect(server.events).toHaveLength(1);
  });

  it("refuses a token with spaces and can forget the token", async () => {
    const server = fakeApi();
    const storage = memoryStorage({ [TOKEN_KEY]: "organizer-secret" });
    render(<App apiUrl="/api" fetch={server.fetch} storage={storage} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Değiştir" }));
    typeToken("two words");
    fireEvent.click(screen.getByRole("button", { name: "Anahtarı kaydet" }));
    expect(screen.getByText(/boşluksuz/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    fireEvent.click(screen.getByRole("button", { name: "Sil" }));
    expect(storage.data.has(TOKEN_KEY)).toBe(false);
    expect(screen.getByText("Organizatör anahtarı gerekli.")).toBeTruthy();
  });

  it("needs no token card with the mock API", async () => {
    render(<App apiUrl="mock" />);
    await act(async () => {});
    expect(screen.queryByLabelText("Organizatör anahtarı")).toBeNull();
    expect(screen.getByText("Yeniden satış kuralı")).toBeTruthy();
  });
});
