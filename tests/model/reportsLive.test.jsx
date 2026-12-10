// @vitest-environment jsdom
// MODEL-09: the reports screen on /reports/* (API-14), with an event's detail.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError, createReportsApi } from "../../apps/reports/src/api/reportsApi.js";
import { TOKEN_KEY, loadToken, normalizeToken, reportSource, saveToken } from "../../apps/reports/src/api/token.js";
import { gatesOf, lastPrice } from "../../apps/reports/src/EventDetail.jsx";
import { Root } from "../../apps/reports/src/Root.jsx";

afterEach(cleanup);

const TOKEN = "organizer-token-1234";
const ALICE = "02" + "11".repeat(32);
const BOB = "03" + "22".repeat(32);
const MINT = "ab".repeat(32);

const SUMMARY = {
  generated_at: "2027-05-21T09:00:00Z",
  events: [
    { event_id: "spring", name: "Bahar", starts_at: "2027-05-14T18:00:00Z", ends_at: "2027-05-14T23:00:00Z", capacity: 10, minted: 3, transferred: 1, used: 2 },
    { event_id: "jazz", name: "Caz", starts_at: "2027-05-15T18:00:00Z", ends_at: "2027-05-15T22:00:00Z", capacity: 10, minted: 0, transferred: 0, used: 0 },
  ],
  checkins_by_hour: [
    { event_id: "spring", hour: "2027-05-14T18:00:00Z", count: 1, by_gate: { "north-1": 1 } },
    { event_id: "spring", hour: "2027-05-14T19:00:00Z", count: 1, by_gate: { south_2: 1 } },
  ],
};
const EVENT = {
  ...SUMMARY.events[0],
  generated_at: SUMMARY.generated_at,
  tz: "Europe/Istanbul",
  checkins_by_hour: [
    { hour: "2027-05-14T21:00:00+03:00", count: 3, by_gate: { "north-1": 2, south_2: 1 } },
    { hour: "2027-05-14T22:00:00+03:00", count: 1, by_gate: { south_2: 1 } },
  ],
};
const TRANSFERS = {
  generated_at: SUMMARY.generated_at,
  event_id: "spring",
  transferred: 1,
  transfers: 2,
  tickets: [
    {
      ticket_id: `${MINT}:0`,
      holder_pubkey: BOB,
      transfer_count: 2,
      moves: [
        { kind: "assignment", txid: "01".repeat(32), outpoint: `${"01".repeat(32)}:0`, from_pubkey: null, to_pubkey: ALICE, at: null, block_height: null, price: null },
        { kind: "transfer", txid: "02".repeat(32), outpoint: `${"02".repeat(32)}:0`, from_pubkey: ALICE, to_pubkey: BOB, at: null, block_height: null, price: 18000 },
        { kind: "transfer", txid: "03".repeat(32), outpoint: `${"03".repeat(32)}:0`, from_pubkey: BOB, to_pubkey: BOB, at: null, block_height: null, price: null },
      ],
    },
    { ticket_id: `${MINT}:1`, holder_pubkey: null, transfer_count: 0, moves: [] },
  ],
};

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map };
}

const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });

function routes(overrides = {}) {
  const table = {
    "/api/reports/summary": json(200, SUMMARY),
    "/api/reports/events/spring?tz=Europe%2FIstanbul": json(200, EVENT),
    "/api/reports/events/spring/transfers": json(200, TRANSFERS),
    ...overrides,
  };
  return vi.fn(async (url) => table[url] ?? json(404, { status: 404, title: "Not found" }));
}

describe("reports client", () => {
  it("sends the bearer token and calls the contract paths", async () => {
    const fetch = routes();
    const api = createReportsApi({ fetch, getToken: () => TOKEN });
    expect(await api.getSummary()).toEqual(SUMMARY);
    await api.getEventReport("spring");
    await api.getTransferReport("spring");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/reports/summary",
      "/api/reports/events/spring?tz=Europe%2FIstanbul",
      "/api/reports/events/spring/transfers",
    ]);
    for (const [, init] of fetch.mock.calls) expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("raises ApiError and NetworkError", async () => {
    const api = createReportsApi({ fetch: vi.fn().mockResolvedValue(json(403, { title: "Forbidden" })) });
    const error = await api.getSummary().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(403);
    const down = createReportsApi({ fetch: vi.fn().mockRejectedValue(new TypeError("offline")) });
    expect(await down.getSummary().catch((e) => e)).toBeInstanceOf(NetworkError);
  });
});

describe("token and source", () => {
  it("stores a normalized token in the session", () => {
    const storage = memoryStorage();
    expect(normalizeToken(" a b ")).toBeNull();
    saveToken(TOKEN, storage);
    expect(storage.map.get(TOKEN_KEY)).toBe(TOKEN);
    expect(loadToken(storage)).toBe(TOKEN);
    saveToken(null, storage);
    expect(loadToken(storage)).toBeNull();
  });

  it("defaults to /api, and 'sample' picks the sample report", () => {
    expect(reportSource({})).toBe("/api");
    expect(reportSource({ VITE_CAMPUS_TICKETS_API: " sample " })).toBe("sample");
  });
});

describe("detail helpers", () => {
  it("collects gates and the last transfer price", () => {
    expect(gatesOf(EVENT.checkins_by_hour)).toEqual(["north-1", "south_2"]);
    expect(lastPrice(TRANSFERS.tickets[0])).toBe(18000);
    expect(lastPrice(TRANSFERS.tickets[1])).toBeNull();
  });
});

describe("live screen", () => {
  async function renderRoot({ fetch = routes(), storage = memoryStorage({ [TOKEN_KEY]: TOKEN }), source } = {}) {
    render(<Root fetch={fetch} storage={storage} source={source} />);
    await act(async () => {});
    return { fetch, storage };
  }

  it("asks for the token first, then loads the summary", async () => {
    const storage = memoryStorage();
    const { fetch } = await renderRoot({ storage });
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Organizatör anahtarı"), { target: { value: "has space" } });
    fireEvent.click(screen.getByRole("button", { name: "Raporları aç" }));
    expect(screen.getByText(/boşluksuz/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Organizatör anahtarı"), { target: { value: TOKEN } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Raporları aç" })));
    expect(storage.map.get(TOKEN_KEY)).toBe(TOKEN);
    expect(screen.getByText(/Canlı veri/)).toBeTruthy();
  });

  it("shows live counts; an event with nothing minted has no attendance", async () => {
    await renderRoot();
    fireEvent.click(screen.getAllByRole("button", { name: "Tablo" })[0]);
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]).getByRole("button", { name: "Bahar" })).toBeTruthy();
    expect(within(rows[1]).getAllByRole("cell").at(-1).textContent).toBe("—");
  });

  it("opens an event's detail and goes back", async () => {
    await renderRoot();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Bahar ayrıntısı" })));
    expect(screen.getByRole("heading", { name: "Bahar" })).toBeTruthy();
    const attendance = document.querySelector('[data-tile="attendance"] dd').textContent.replace(/\s/g, "");
    expect(attendance).toBe("%67");
    expect(screen.getByText("1 bilet toplam 2 kez devredildi.")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Tablo" })[0]); // hourly; the chain card has its own
    const hourTable = screen.getByRole("table", { name: /kapı başına saatlik giriş/ });
    const header = within(hourTable).getAllByRole("columnheader").map((th) => th.textContent);
    expect(header).toEqual(["Saat", "north-1", "south_2", "Toplam"]);
    const firstHour = within(hourTable).getAllByRole("row")[1];
    expect(within(firstHour).getAllByRole("cell").map((c) => c.textContent)).toEqual(["2", "1", "3"]);
    const moves = screen.getByRole("table", { name: /bilet başına devir/ });
    const moved = within(moves).getAllByRole("row").slice(1);
    expect(moved).toHaveLength(1); // tickets with no moves are left out
    expect(within(moved[0]).getByText(`${MINT.slice(0, 8)}…:0`).getAttribute("title")).toBe(`${MINT}:0`);
    expect(within(moved[0]).getAllByRole("cell").map((c) => c.textContent).slice(1)).toEqual(["2", "180,00"]);
    fireEvent.click(screen.getByRole("button", { name: "Tüm etkinlikler" }));
    expect(screen.getByRole("button", { name: "Bahar ayrıntısı" })).toBeTruthy();
  });

  it("asks for a new token when the API refuses it", async () => {
    await renderRoot({ fetch: routes({ "/api/reports/summary": json(403, { title: "Forbidden" }) }) });
    expect(screen.getByText("Anahtar reddedildi.")).toBeTruthy();
    expect(screen.getByLabelText("Organizatör anahtarı")).toBeTruthy();
  });

  it("explains an unreachable server and retries", async () => {
    const fetch = routes();
    const real = fetch.getMockImplementation();
    fetch.mockImplementationOnce(async () => {
      throw new TypeError("offline");
    });
    await renderRoot({ fetch });
    expect(screen.getByText("Sunucuya ulaşılamadı.")).toBeTruthy();
    fetch.mockImplementation(real);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(screen.getByText(/Canlı veri/)).toBeTruthy();
  });

  it("sample source needs no token and no server", async () => {
    const fetch = vi.fn();
    await renderRoot({ fetch, storage: memoryStorage(), source: "sample" });
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText(/Örnek veri/)).toBeTruthy();
  });
});
