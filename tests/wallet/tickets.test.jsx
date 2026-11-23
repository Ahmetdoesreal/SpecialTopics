// @vitest-environment jsdom
// WALLET-04: the holder's tickets from GET /tickets?holder_pubkey=, as event cards.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/wallet/src/App.jsx";
import { ApiError, NetworkError, createWalletApi } from "../../apps/wallet/src/api/walletApi.js";
import { openWalletStore } from "../../apps/wallet/src/keys/storage.js";
import {
  STATUS_LABELS,
  TicketList,
  formatEventDate,
  shortTicketId,
} from "../../apps/wallet/src/tickets/TicketList.jsx";
import { sortTickets } from "../../apps/wallet/src/tickets/useTickets.js";
import { assertValid, validateEvent, validateTicket } from "../panel/contract.js";

afterEach(cleanup);

const KEY = "02" + "ab".repeat(32);
const MINT = "c0".repeat(32);

const EVENTS = {
  "bahar-senligi-2027": {
    id: "bahar-senligi-2027",
    name: "Bahar Şenliği 2027",
    venue: "Amfi",
    starts_at: "2027-05-14T15:00:00Z",
    ends_at: "2027-05-14T20:00:00Z",
    capacity: 300,
    price: 25000,
    currency: "TRY",
    resale_cap: 20000,
    status: "minted",
    max_transfers: 3,
    mint_txid: MINT,
  },
  "kis-konseri": {
    id: "kis-konseri",
    name: "Kış Konseri",
    starts_at: "2027-01-20T17:30:00Z",
    ends_at: "2027-01-20T21:00:00Z",
    capacity: 120,
    price: 15000,
    currency: "TRY",
    resale_cap: 15000,
    status: "finished",
    max_transfers: 3,
    mint_txid: "d1".repeat(32),
  },
};

function ticket(eventId, vout, extra = {}) {
  const txid = EVENTS[eventId]?.mint_txid ?? "e2".repeat(32);
  return {
    id: `${txid}:${vout}`,
    iri: `https://campus-tickets.example/ticket/${txid}:${vout}`,
    event_id: eventId,
    outpoint: `${"aa".repeat(32)}:0`,
    status: "assigned",
    holder_pubkey: KEY,
    transfer_count: 0,
    lock_height: 217370,
    checked_in_at: null,
    ...extra,
  };
}

const TICKETS = [
  ticket("kis-konseri", 3, { status: "used", checked_in_at: "2027-01-20T17:41:00Z" }),
  ticket("bahar-senligi-2027", 12, { transfer_count: 2 }),
];

function fakeApi({ tickets = TICKETS, events = EVENTS } = {}) {
  return {
    listTickets: vi.fn(async () => structuredClone(tickets)),
    getEvent: vi.fn(async (id) => {
      if (!events[id]) throw new ApiError(404, { status: 404, title: "Not found" });
      return structuredClone(events[id]);
    }),
  };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

describe("fixtures", () => {
  it("match the contract", () => {
    Object.values(EVENTS).forEach((event) => assertValid(validateEvent, event));
    TICKETS.forEach((t) => assertValid(validateTicket, t));
  });
});

describe("createWalletApi", () => {
  it("lists tickets by holder key and reads events", async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(200, TICKETS));
    const api = createWalletApi({ fetch });
    expect(await api.listTickets(KEY)).toEqual(TICKETS);
    expect(fetch.mock.calls[0][0]).toBe(`/api/tickets?holder_pubkey=${KEY}`);
    expect(fetch.mock.calls[0][1].method).toBeUndefined();
    fetch.mockResolvedValue(jsonResponse(200, EVENTS["kis-konseri"]));
    await api.getEvent("kis-konseri");
    expect(fetch.mock.calls[1][0]).toBe("/api/events/kis-konseri");
  });

  it("encodes path and query values", async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(200, []));
    const api = createWalletApi({ fetch, baseUrl: "http://api.test" });
    await api.listTickets("a&b=c");
    await api.getEvent("../x");
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      "http://api.test/tickets?holder_pubkey=a%26b%3Dc",
      "http://api.test/events/..%2Fx",
    ]);
  });

  it("raises ApiError with the problem and NetworkError when offline", async () => {
    const problem = { type: "/problems/validation", title: "Validation failed", status: 422, code: "validation_failed" };
    const failing = createWalletApi({ fetch: vi.fn().mockResolvedValue(jsonResponse(422, problem)) });
    const error = await failing.listTickets("x").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem).toEqual(problem);
    const offline = createWalletApi({ fetch: vi.fn().mockRejectedValue(new TypeError("offline")) });
    expect(await offline.listTickets(KEY).catch((e) => e)).toBeInstanceOf(NetworkError);
  });

  it("aborts requests that take too long", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(
        (_url, { signal }) =>
          new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
      );
      const pending = createWalletApi({ fetch, timeoutMs: 50 }).listTickets(KEY).catch((e) => e);
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toBeInstanceOf(NetworkError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("helpers", () => {
  it("shortens ticket ids for display", () => {
    expect(shortTicketId(`${MINT}:12`)).toBe("c0c0c0c0…:12");
  });

  it("formats event dates in Istanbul time", () => {
    expect(formatEventDate("2027-05-14T15:00:00Z")).toMatch(/14 Mayıs 2027.*18:00/);
    expect(formatEventDate("nope")).toBe("");
  });

  it("puts usable tickets first, then by start date", () => {
    const withEvents = [
      { ...TICKETS[0], event: EVENTS["kis-konseri"] },
      { ...TICKETS[1], event: EVENTS["bahar-senligi-2027"] },
      { ...ticket("kis-konseri", 1), event: EVENTS["kis-konseri"] },
    ];
    expect(sortTickets(withEvents).map((t) => t.id)).toEqual([
      withEvents[2].id,
      withEvents[1].id,
      withEvents[0].id,
    ]);
  });

  it("labels every contract status", () => {
    for (const status of ["unassigned", "assigned", "used", "void"]) expect(STATUS_LABELS[status]).toBeTruthy();
  });
});

describe("TicketList", () => {
  async function renderList(api) {
    render(<TicketList api={api} publicKey={KEY} />);
    await act(async () => {});
  }

  it("shows one card per ticket with event name, date, venue and status", async () => {
    const api = fakeApi();
    await renderList(api);
    expect(api.listTickets).toHaveBeenCalledWith(KEY);
    expect(api.getEvent).toHaveBeenCalledTimes(2);
    const cards = screen.getAllByRole("listitem");
    expect(cards.map((card) => within(card).getByRole("heading").textContent)).toEqual([
      "Bahar Şenliği 2027",
      "Kış Konseri",
    ]);
    const spring = within(cards[0]);
    expect(spring.getByText("Kullanılmamış")).toBeTruthy();
    expect(spring.getByText("Amfi")).toBeTruthy();
    expect(spring.getByText(/14 Mayıs 2027/).getAttribute("dateTime")).toBe("2027-05-14T15:00:00Z");
    expect(spring.getByText(/2 kez devredildi/)).toBeTruthy();
    expect(spring.getByTitle(`${MINT}:12`).textContent).toBe("c0c0c0c0…:12");
    const winter = within(cards[1]);
    expect(winter.getByText("Kullanıldı")).toBeTruthy();
    expect(winter.queryByText("Yer")).toBeNull();
    expect(cards[1].className).toContain("wallet__ticket--used");
  });

  it("loads each event once even with several tickets for it", async () => {
    const api = fakeApi({ tickets: [ticket("kis-konseri", 1), ticket("kis-konseri", 2)] });
    await renderList(api);
    expect(api.getEvent).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("still shows a ticket whose event cannot be loaded", async () => {
    await renderList(fakeApi({ tickets: [ticket("silinmis", 0)] }));
    const card = screen.getByRole("listitem");
    expect(within(card).getByRole("heading").textContent).toBe("silinmis");
    expect(within(card).getByText("Etkinlik bilgisi alınamadı.")).toBeTruthy();
  });

  it("explains an empty wallet", async () => {
    await renderList(fakeApi({ tickets: [] }));
    expect(screen.getByText(/Henüz biletiniz yok/)).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it.each([
    [new NetworkError(new Error("x")), /Sunucuya ulaşılamadı/],
    [new ApiError(500, null), /Sunucu isteği yanıtlayamadı/],
  ])("reports %s and recovers on refresh", async (error, text) => {
    const api = fakeApi();
    api.listTickets.mockRejectedValueOnce(error);
    await renderList(api);
    expect(screen.getByRole("alert").textContent).toMatch(text);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yenile" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("keeps the cards while refreshing and picks up new tickets", async () => {
    const api = fakeApi();
    await renderList(api);
    let resolve;
    api.listTickets.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    expect(screen.getByRole("button", { name: "Yükleniyor…" }).disabled).toBe(true);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    await act(async () => resolve([...TICKETS, ticket("kis-konseri", 7)]));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("ignores an answer that arrives after unmount", async () => {
    const api = fakeApi();
    let resolve;
    api.listTickets.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = render(<TicketList api={api} publicKey={KEY} />);
    unmount();
    await act(async () => resolve(TICKETS));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe("wallet app", () => {
  it("lists the tickets of the wallet's own key once the wallet exists", async () => {
    const api = fakeApi();
    const walletOptions = {
      openStore: () => openWalletStore({ indexedDB: new IDBFactory() }),
      storage: { persist: vi.fn().mockResolvedValue(true) },
      now: () => new Date("2027-05-01T10:00:00Z"),
      pinOptions: { iterations: 1000 },
    };
    render(<App walletOptions={walletOptions} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan oluştur" });
    expect(api.listTickets).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cüzdan oluştur" }));
    fireEvent.change(screen.getByLabelText("PIN"), { target: { value: "482915" } });
    fireEvent.change(screen.getByLabelText("PIN (tekrar)"), { target: { value: "482915" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cüzdanı oluştur" })));
    // Key derivation (BIP39 PBKDF2) can take over a second when the suite runs in parallel.
    await screen.findByRole("heading", { name: "Biletlerim" }, { timeout: 10_000 });
    const key = screen.getByText(/^0[23][0-9a-f]{64}$/).textContent;
    // The list loads in an effect after the heading renders: wait for the request.
    await waitFor(() => expect(api.listTickets).toHaveBeenCalledWith(key), { timeout: 5_000 });
    expect(await screen.findAllByRole("listitem")).toHaveLength(2);
  }, 15_000);
});
