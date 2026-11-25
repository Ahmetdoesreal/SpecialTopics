// @vitest-environment jsdom
// WALLET-06: the wallet without a connection. The last ticket list is saved per
// key and shown, with its age, when the network fails; check-in still works,
// transfers wait for a connection, and the list refreshes when the browser is
// back online. The service worker serves the app shell offline.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError } from "../../apps/wallet/src/api/walletApi.js";
import { registerWorker } from "../../apps/wallet/src/offline/registerWorker.js";
import {
  CACHE_PREFIX,
  CACHE_VERSION,
  MAX_AGE_MS,
  createTicketCache,
} from "../../apps/wallet/src/offline/ticketCache.js";
import { TicketList, savedAtText } from "../../apps/wallet/src/tickets/TicketList.jsx";
import { memoryStorage } from "./memoryStorage.js";

afterEach(cleanup);

const KEY = "02" + "ab".repeat(32);
const OTHER = "03" + "cd".repeat(32);
const NOW = Date.parse("2027-05-10T12:00:00Z");
const EVENT = {
  id: "bahar",
  name: "Bahar Şenliği",
  venue: "Amfi",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  resale_cap: 20000,
  currency: "TRY",
  max_transfers: 3,
};
const TICKET = {
  id: `${"c0".repeat(32)}:4`,
  event_id: "bahar",
  outpoint: `${"aa".repeat(32)}:0`,
  status: "assigned",
  holder_pubkey: KEY,
  transfer_count: 0,
  lock_height: 217370,
  checked_in_at: null,
};

function onlineApi(tickets = [TICKET]) {
  return {
    listTickets: vi.fn(async () => structuredClone(tickets)),
    getEvent: vi.fn(async () => structuredClone(EVENT)),
  };
}

function offlineApi() {
  return {
    listTickets: vi.fn(async () => {
      throw new NetworkError(new TypeError("Failed to fetch"));
    }),
    getEvent: vi.fn(async () => {
      throw new NetworkError(new TypeError("Failed to fetch"));
    }),
  };
}

function savedCache(savedAt = NOW - 3_600_000, tickets = [{ ...TICKET, event: EVENT }]) {
  const storage = memoryStorage();
  createTicketCache({ storage, now: () => savedAt }).write(KEY, tickets);
  return { storage, cache: createTicketCache({ storage, now: () => NOW }) };
}

describe("the ticket cache", () => {
  it("keeps one list per key and reads it back with its time", () => {
    const storage = memoryStorage();
    const cache = createTicketCache({ storage, now: () => NOW });
    expect(cache.read(KEY)).toBeNull();
    expect(cache.write(KEY, [TICKET])).toBe(true);
    expect(cache.read(KEY)).toEqual({ tickets: [TICKET], savedAt: NOW });
    expect(cache.read(OTHER)).toBeNull();
    expect(JSON.parse(storage.getItem(CACHE_PREFIX + KEY)).version).toBe(CACHE_VERSION);
  });

  it("refuses keys that are not holder keys (no stray entries)", () => {
    const storage = memoryStorage();
    const cache = createTicketCache({ storage });
    expect(cache.write("../x", [TICKET])).toBe(false);
    expect(cache.write(undefined, [TICKET])).toBe(false);
    expect(cache.write(KEY, "not a list")).toBe(false);
    expect(storage.items.size).toBe(0);
  });

  it.each([
    ["broken JSON", "{"],
    ["another version", JSON.stringify({ version: 99, publicKey: KEY, savedAt: NOW, tickets: [] })],
    ["another key inside", JSON.stringify({ version: 1, publicKey: OTHER, savedAt: NOW, tickets: [] })],
    ["a malformed ticket", JSON.stringify({ version: 1, publicKey: KEY, savedAt: NOW, tickets: [{ id: 1 }] })],
    ["no time", JSON.stringify({ version: 1, publicKey: KEY, tickets: [] })],
  ])("drops an entry with %s", (_name, raw) => {
    const storage = memoryStorage();
    storage.setItem(CACHE_PREFIX + KEY, raw);
    expect(createTicketCache({ storage, now: () => NOW }).read(KEY)).toBeNull();
    expect(storage.getItem(CACHE_PREFIX + KEY)).toBeNull();
  });

  it("drops a list older than the age limit", () => {
    const storage = memoryStorage();
    createTicketCache({ storage, now: () => NOW - MAX_AGE_MS - 1 }).write(KEY, [TICKET]);
    expect(createTicketCache({ storage, now: () => NOW }).read(KEY)).toBeNull();
    createTicketCache({ storage, now: () => NOW - MAX_AGE_MS }).write(KEY, [TICKET]);
    expect(createTicketCache({ storage, now: () => NOW }).read(KEY)).not.toBeNull();
  });

  it("survives a full or disabled storage without throwing", () => {
    const full = createTicketCache({ storage: memoryStorage({ full: true }) });
    expect(full.write(KEY, [TICKET])).toBe(false);
    const broken = createTicketCache({ storage: memoryStorage({ broken: true }) });
    expect(broken.write(KEY, [TICKET])).toBe(false);
    expect(broken.read(KEY)).toBeNull();
    expect(() => broken.clearAll()).not.toThrow();
  });

  it("clearAll removes every saved list and nothing else", () => {
    const storage = memoryStorage();
    storage.setItem("other-app", "keep");
    const cache = createTicketCache({ storage, now: () => NOW });
    cache.write(KEY, [TICKET]);
    cache.write(OTHER, []);
    cache.clearAll();
    expect([...storage.items.keys()]).toEqual(["other-app"]);
  });
});

describe("the ticket list with a saved list", () => {
  it("shows the saved tickets at once, before the network answers", async () => {
    const { cache } = savedCache();
    let answer;
    const api = {
      listTickets: vi.fn(() => new Promise((resolve) => (answer = resolve))),
      getEvent: vi.fn(async () => EVENT),
    };
    render(<TicketList api={api} publicKey={KEY} cache={cache} now={() => NOW} />);
    expect(screen.getByRole("heading", { name: "Bahar Şenliği" })).toBeTruthy();
    expect(screen.queryByText("Biletler yükleniyor…")).toBeNull();
    expect(screen.getByRole("button", { name: "Yükleniyor…" })).toBeTruthy();
    await act(async () => answer([TICKET]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Yenile" })).toBeTruthy());
  });

  it("keeps the saved tickets offline and says how old they are", async () => {
    const savedAt = NOW - 3_600_000;
    const { cache } = savedCache(savedAt);
    render(<TicketList api={offlineApi()} publicKey={KEY} cache={cache} now={() => NOW} onCheckIn={() => {}} onTransfer={() => {}} />);
    const notice = await screen.findByText("Çevrimdışı.");
    const box = notice.closest("[role]") ?? notice.parentElement;
    expect(box.textContent).toContain(savedAtText(savedAt));
    expect(box.querySelector("time").getAttribute("dateTime")).toBe(new Date(savedAt).toISOString());
    expect(screen.queryByText("Biletler alınamadı.")).toBeNull();
    const card = screen.getByRole("heading", { name: "Bahar Şenliği" }).closest("li");
    // Check-in signs on the phone: it works offline. A transfer needs the API.
    expect(within(card).getByRole("button", { name: "Kapıda göster" }).disabled).toBe(false);
    expect(within(card).getByRole("button", { name: "Devret (bağlantı gerekli)" }).disabled).toBe(true);
  });

  it("refreshes by itself when the browser is back online", async () => {
    const { cache } = savedCache();
    const api = offlineApi();
    render(<TicketList api={api} publicKey={KEY} cache={cache} now={() => NOW} onTransfer={() => {}} />);
    await screen.findByText("Çevrimdışı.");
    const online = onlineApi();
    api.listTickets.mockImplementation(online.listTickets);
    api.getEvent.mockImplementation(online.getEvent);
    await act(async () => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(screen.queryByText("Çevrimdışı.")).toBeNull());
    expect(screen.getByRole("button", { name: "Devret" }).disabled).toBe(false);
  });

  it("saves every list it reads, with the time", async () => {
    const storage = memoryStorage();
    const cache = createTicketCache({ storage, now: () => NOW });
    render(<TicketList api={onlineApi()} publicKey={KEY} cache={cache} now={() => NOW} />);
    await screen.findByRole("heading", { name: "Bahar Şenliği" });
    await waitFor(() => expect(cache.read(KEY)?.tickets).toHaveLength(1));
    expect(cache.read(KEY)).toEqual({ tickets: [{ ...TICKET, event: EVENT }], savedAt: NOW });
  });

  it("keeps a saved event when a refresh cannot load it", async () => {
    const { cache } = savedCache();
    const api = onlineApi();
    api.getEvent.mockRejectedValue(new ApiError(503, { code: "store_unavailable" }));
    render(<TicketList api={api} publicKey={KEY} cache={cache} now={() => NOW} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Yenile" })).toBeTruthy());
    expect(screen.getByRole("heading", { name: "Bahar Şenliği" })).toBeTruthy();
    expect(cache.read(KEY).tickets[0].event).toEqual(EVENT);
  });

  it("reports a server error as an error, not as offline", async () => {
    const { cache } = savedCache();
    const api = onlineApi();
    api.listTickets.mockRejectedValue(new ApiError(500, { code: "internal_error" }));
    render(<TicketList api={api} publicKey={KEY} cache={cache} now={() => NOW} />);
    expect(await screen.findByText("Biletler alınamadı.")).toBeTruthy();
    expect(screen.queryByText("Çevrimdışı.")).toBeNull();
    expect(screen.getByRole("heading", { name: "Bahar Şenliği" })).toBeTruthy(); // still shown
  });

  it("shows nothing saved for another key", async () => {
    const { cache } = savedCache();
    render(<TicketList api={offlineApi()} publicKey={OTHER} cache={cache} now={() => NOW} />);
    expect(await screen.findByText("Biletler alınamadı.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Bahar Şenliği" })).toBeNull();
  });

  it("works as before without a cache", async () => {
    render(<TicketList api={offlineApi()} publicKey={KEY} now={() => NOW} />);
    expect(await screen.findByText("Biletler alınamadı.")).toBeTruthy();
  });
});

// --- Service worker ----------------------------------------------------------

const WORKER = readFileSync(resolve(__dirname, "../../apps/wallet/public/sw.js"), "utf8");
const ORIGIN = "https://wallet.example";

function fakeCaches() {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    const key = (request) => (typeof request === "string" ? new URL(request, ORIGIN).href : request.url);
    return {
      match: async (request) => store.get(key(request))?.clone(),
      put: async (request, response) => void store.set(key(request), response),
    };
  };
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

function loadWorker(fetch) {
  const listeners = {};
  const caches = fakeCaches();
  const self = {
    location: new URL(ORIGIN),
    addEventListener: (type, listener) => (listeners[type] = listener),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => {}) },
  };
  vm.runInNewContext(WORKER, { self, caches, fetch, URL, Response, Promise });
  return { worker: self.walletWorker, listeners, caches, self };
}

const request = (path, { mode = "cors", method = "GET", origin = ORIGIN } = {}) => ({
  url: new URL(path, origin).href,
  mode,
  method,
});

describe("the service worker", () => {
  it("serves pages and hashed assets, and never touches the API", () => {
    const { worker } = loadWorker(vi.fn());
    expect(worker.strategyFor(request("/", { mode: "navigate" }))).toBe("page");
    expect(worker.strategyFor(request("/?demo", { mode: "navigate" }))).toBe("page");
    expect(worker.strategyFor(request("/assets/index-3f2a.js"))).toBe("asset");
    expect(worker.strategyFor(request("/api/tickets?holder_pubkey=x"))).toBe("network");
    expect(worker.strategyFor(request("/api/tickets", { mode: "navigate" }))).toBe("network");
    expect(worker.strategyFor(request("/assets/x.js", { method: "POST" }))).toBe("network");
    expect(worker.strategyFor(request("/assets/x.js", { origin: "https://cdn.example" }))).toBe("network");
    expect(worker.strategyFor(request("/sw.js"))).toBe("network");
  });

  it("loads pages from the network and falls back to the last one offline", async () => {
    let online = true;
    const fetch = vi.fn(async () => {
      if (!online) throw new TypeError("Failed to fetch");
      return new Response("<html>v2</html>", { status: 200 });
    });
    const { worker } = loadWorker(fetch);
    expect(await (await worker.page(request("/", { mode: "navigate" }))).text()).toBe("<html>v2</html>");
    online = false;
    expect(await (await worker.page(request("/?demo", { mode: "navigate" }))).text()).toBe("<html>v2</html>");
  });

  it("fails offline when no page was ever saved", async () => {
    const { worker } = loadWorker(vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(worker.page(request("/", { mode: "navigate" }))).rejects.toThrow("Failed to fetch");
  });

  it("does not save an error page as the offline page", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
      .mockResolvedValueOnce(new Response("down", { status: 502 }))
      .mockRejectedValue(new TypeError("offline"));
    const { worker } = loadWorker(fetch);
    await worker.page(request("/", { mode: "navigate" }));
    await worker.page(request("/", { mode: "navigate" }));
    expect(await (await worker.page(request("/", { mode: "navigate" }))).text()).toBe("ok");
  });

  it("reads an asset from the network once, then from the cache", async () => {
    const fetch = vi.fn(async () => new Response("code", { status: 200 }));
    const { worker } = loadWorker(fetch);
    await worker.asset(request("/assets/a.js"));
    expect(await (await worker.asset(request("/assets/a.js"))).text()).toBe("code");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("deletes the caches of older versions when it activates", async () => {
    const { listeners, caches, worker, self } = loadWorker(vi.fn());
    await caches.open("wallet-shell-v0");
    await caches.open(worker.VERSION);
    let done;
    listeners.activate({ waitUntil: (promise) => (done = promise) });
    await done;
    expect(await caches.keys()).toEqual([worker.VERSION]);
    expect(self.clients.claim).toHaveBeenCalled();
  });

  it("answers only page and asset requests itself", () => {
    const { listeners } = loadWorker(vi.fn(async () => new Response("ok", { status: 200 })));
    for (const [path, mode, answers] of [
      ["/", "navigate", true],
      ["/assets/a.js", "cors", true],
      ["/api/tickets", "cors", false],
    ]) {
      const respondWith = vi.fn();
      listeners.fetch({ request: request(path, { mode }), respondWith });
      expect(respondWith.mock.calls.length > 0).toBe(answers);
    }
  });
});

describe("registerWorker", () => {
  it("registers the worker for the whole app", async () => {
    const register = vi.fn(async () => ({ scope: "/" }));
    expect(await registerWorker({ navigator: { serviceWorker: { register } } })).toEqual({ scope: "/" });
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
  });

  it("gives null where there are no workers or registration fails", async () => {
    expect(await registerWorker({ navigator: {} })).toBeNull();
    expect(await registerWorker({ navigator: undefined })).toBeNull();
    const register = vi.fn().mockRejectedValue(new Error("SecurityError"));
    expect(await registerWorker({ navigator: { serviceWorker: { register } } })).toBeNull();
  });
});
