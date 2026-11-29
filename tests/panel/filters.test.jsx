// @vitest-environment jsdom
// PANEL-09: filters, empty and error states on the event list and event detail.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../apps/organizer-panel/src/api/mockApi.js";
import { EventDetail } from "../../apps/organizer-panel/src/events/EventDetail.jsx";
import { EventList } from "../../apps/organizer-panel/src/events/EventList.jsx";
import {
  EMPTY_EVENT_FILTER,
  activeFilters,
  filterEvents,
  fold,
  searchTickets,
} from "../../apps/organizer-panel/src/events/filters.js";

afterEach(cleanup);

const NOW = Date.parse("2027-05-01T12:00:00Z");

function event(id, name, status, startsAt, endsAt) {
  return {
    id,
    name,
    starts_at: startsAt,
    ends_at: endsAt,
    capacity: 300,
    price: 25000,
    currency: "TRY",
    resale_cap: 20000,
    status,
    max_transfers: 3,
    mint_txid: status === "draft" ? null : "ab".repeat(32),
  };
}

const EVENTS = [
  event("kis-konseri", "Kış Konseri", "finished", "2027-01-20T17:30:00Z", "2027-01-20T21:00:00Z"),
  event("bahar-senligi-2027", "Bahar Şenliği 2027", "minted", "2027-05-14T15:00:00Z", "2027-05-14T20:00:00Z"),
  event("ilkbahar-dinletisi", "İlkbahar Dinletisi", "minted", "2027-04-30T17:00:00Z", "2027-05-01T13:00:00Z"),
  event("guz-gecesi", "Güz Gecesi", "draft", "2027-10-10T17:00:00Z", "2027-10-10T22:00:00Z"),
];

const ids = (list) => list.map((e) => e.id);

// --- Pure filters -------------------------------------------------------------------------

describe("fold", () => {
  it.each([
    ["Şenlik", "senlik"],
    ["ŞENLİK", "senlik"],
    ["IŞIK", "isik"], // Turkish I is ı, then i
    ["İlkbahar", "ilkbahar"],
    ["  Güz   Gecesi ", "guz gecesi"],
    [null, ""],
  ])("%j → %j", (text, folded) => {
    expect(fold(text)).toBe(folded);
  });
});

describe("filterEvents", () => {
  it("is everything without a filter", () => {
    expect(ids(filterEvents(EVENTS, EMPTY_EVENT_FILTER, NOW))).toEqual(ids(EVENTS));
  });

  it("matches every word against the name or the id, ignoring case and accents", () => {
    const q = (query) => ids(filterEvents(EVENTS, { ...EMPTY_EVENT_FILTER, query }, NOW));
    expect(q("şenliği")).toEqual(["bahar-senligi-2027"]);
    expect(q("SENLIG")).toEqual(["bahar-senligi-2027"]);
    expect(q("BAHAR")).toEqual(["bahar-senligi-2027", "ilkbahar-dinletisi"]);
    expect(q("bahar 2027")).toEqual(["bahar-senligi-2027"]);
    expect(q("guz-gecesi")).toEqual(["guz-gecesi"]);
    expect(q("opera")).toEqual([]);
  });

  it("splits past and upcoming by the end time; an event under way is upcoming", () => {
    const when = (w) => ids(filterEvents(EVENTS, { ...EMPTY_EVENT_FILTER, when: w }, NOW));
    expect(when("past")).toEqual(["kis-konseri"]);
    expect(when("upcoming")).toEqual(["bahar-senligi-2027", "ilkbahar-dinletisi", "guz-gecesi"]);
    expect(ids(filterEvents(EVENTS, { ...EMPTY_EVENT_FILTER, when: "past" }, Date.parse("2027-05-01T13:00:00Z")))).toEqual([
      "kis-konseri",
      "ilkbahar-dinletisi",
    ]);
  });

  it("combines status, date and text", () => {
    const filter = { status: "minted", when: "upcoming", query: "bahar" };
    expect(ids(filterEvents(EVENTS, filter, NOW))).toEqual(["bahar-senligi-2027", "ilkbahar-dinletisi"]);
    expect(activeFilters(filter)).toBe(3);
    expect(activeFilters({ ...EMPTY_EVENT_FILTER, query: "   " })).toBe(0);
  });

  it("does not change the list", () => {
    const copy = structuredClone(EVENTS);
    filterEvents(EVENTS, { status: "draft", when: "past", query: "x" }, NOW);
    expect(EVENTS).toEqual(copy);
  });
});

const MINT = "ab".repeat(32);
const KEY_A = "02" + "11".repeat(32);
const KEY_B = "03" + "c4".repeat(32);
const ticket = (vout, extra = {}) => ({
  id: `${MINT}:${vout}`,
  event_id: "bahar-senligi-2027",
  outpoint: `${MINT}:${vout}`,
  status: "unassigned",
  holder_pubkey: null,
  transfer_count: 0,
  checked_in_at: null,
  ...extra,
});
const TICKETS = [
  ticket(0, { status: "used", holder_pubkey: KEY_A, outpoint: `${"cd".repeat(32)}:0`, checked_in_at: "2027-05-14T18:10:00Z" }),
  ticket(1, { status: "assigned", holder_pubkey: KEY_B, outpoint: `${"ef".repeat(32)}:0`, transfer_count: 1 }),
  ticket(11, { status: "void", holder_pubkey: KEY_A, replaced_by: `${"99".repeat(32)}:0` }),
  { ...ticket(0), id: `${"99".repeat(32)}:0`, outpoint: `${"99".repeat(32)}:0`, status: "assigned", holder_pubkey: KEY_A, replaces: `${MINT}:11` },
  ticket(4),
];
const vouts = (list) => list.map((t) => t.id.slice(-2).replace(":", ""));

describe("searchTickets", () => {
  it("finds a ticket by its number; a replacement by its original's", () => {
    expect(vouts(searchTickets(TICKETS, "#2"))).toEqual(["1"]);
    expect(vouts(searchTickets(TICKETS, "12"))).toEqual(["11", "0"]); // #12 and its replacement
    expect(searchTickets(TICKETS, "#99")).toEqual([]);
  });

  it("finds by part of the ticket id, the current outpoint or the holder key", () => {
    expect(vouts(searchTickets(TICKETS, "efefef"))).toEqual(["1"]);
    expect(searchTickets(TICKETS, "C4C4C4")).toHaveLength(1); // keys ignore case
    expect(searchTickets(TICKETS, ` ${KEY_A} `)).toHaveLength(3);
    expect(searchTickets(TICKETS, "abc")).toEqual([]); // too short for a hex search
  });

  it("is every ticket for an empty search", () => {
    expect(searchTickets(TICKETS, "  ")).toBe(TICKETS);
  });
});

// --- Event list -----------------------------------------------------------------------------

describe("EventList filters", () => {
  const props = (extra = {}) => ({ status: "ready", events: EVENTS, error: null, refresh: vi.fn(), now: () => NOW, ...extra });
  const rows = () => screen.queryAllByRole("row").slice(1).map((r) => r.dataset.eventId);

  it("searches, filters by date and status, counts and clears", () => {
    render(<EventList {...props()} />);
    expect(screen.getByText("4 etkinlik.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Süzgeçleri temizle/ })).toBeNull();

    fireEvent.change(screen.getByLabelText("Ara"), { target: { value: "bahar" } });
    expect(rows()).toEqual(["bahar-senligi-2027", "ilkbahar-dinletisi"]);
    fireEvent.change(screen.getByLabelText("Tarih"), { target: { value: "upcoming" } });
    fireEvent.change(screen.getByLabelText("Durum"), { target: { value: "minted" } });
    expect(rows()).toEqual(["bahar-senligi-2027", "ilkbahar-dinletisi"]);
    expect(screen.getByText("4 etkinlikten 2 tanesi gösteriliyor.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Ara"), { target: { value: "kış" } });
    expect(rows()).toEqual([]);
    expect(screen.getByText(/Süzgeçlere uyan etkinlik yok/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Süzgeçleri temizle (3)" }));
    expect(rows()).toHaveLength(4);
    expect(screen.getByLabelText("Ara").value).toBe("");
    expect(screen.getByLabelText("Durum").value).toBe("all");
  });

  it("says when there are no events yet, but not while loading or after a failure", () => {
    const { rerender } = render(<EventList {...props({ events: [], status: "loading" })} />);
    expect(screen.getByText("Etkinlikler yükleniyor…")).toBeTruthy();
    expect(screen.queryByText(/Henüz etkinlik yok/)).toBeNull();
    rerender(<EventList {...props({ events: [], status: "error", error: new TypeError("Failed to fetch") })} />);
    expect(screen.getByRole("alert").textContent).toMatch(/^Etkinlikler alınamadı\./);
    expect(screen.queryByText(/Henüz etkinlik yok/)).toBeNull();
    rerender(<EventList {...props({ events: [] })} />);
    expect(screen.getByText(/Henüz etkinlik yok/)).toBeTruthy();
    expect(screen.queryByText(/etkinlik\.$/)).toBeNull(); // no count line for an empty list
  });

  it("keeps the list and the filter when a refresh fails, says when it was loaded, and retries", () => {
    const refresh = vi.fn();
    const loadedAt = Date.parse("2027-05-01T09:05:00Z");
    const { rerender } = render(<EventList {...props({ refresh, loadedAt })} />);
    fireEvent.change(screen.getByLabelText("Durum"), { target: { value: "draft" } });
    rerender(<EventList {...props({ refresh, loadedAt, status: "error", error: new ApiError(503, { detail: "bakımda" }) })} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Liste yenilenemedi; son alınan liste gösteriliyor.");
    expect(alert.querySelector("time").textContent).toBe("12:05");
    expect(rows()).toEqual(["guz-gecesi"]);
    fireEvent.click(within(alert.closest(".panel__retry") ?? document.body).getByRole("button", { name: "Tekrar dene" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

// --- Event detail ---------------------------------------------------------------------------

describe("EventDetail filters", () => {
  const SPRING = EVENTS[1];
  const api = (tickets = TICKETS) => ({ listTickets: vi.fn(async () => structuredClone(tickets)) });
  async function show(a) {
    render(<EventDetail api={a} events={[SPRING]} pollMs={0} explorer={null} />);
    await act(async () => {});
  }
  const rowNames = () =>
    within(screen.getByRole("table", { name: "Bahar Şenliği 2027 biletleri" }))
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("th").textContent.trim());

  it("searches tickets together with the status filter, with counts for the search", async () => {
    await show(api());
    expect(screen.getByText("5 bilet.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Bilet ara"), { target: { value: KEY_A } });
    expect(rowNames()).toEqual(["#1", "#12 yedeği", "#12 → #12 yedeği"]);
    expect(screen.getByRole("button", { name: "Kullanılan (1)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Geçersiz (1)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Satılan (2)" }));
    expect(rowNames()).toEqual(["#1", "#12 yedeği"]);
    expect(screen.getByText("5 biletten 2 tanesi gösteriliyor.")).toBeTruthy();
  });

  it("says when nothing matches and clears search and filter together", async () => {
    await show(api());
    fireEvent.click(screen.getByRole("button", { name: "Kullanılan (1)" }));
    fireEvent.change(screen.getByLabelText("Bilet ara"), { target: { value: "#5" } });
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("Aramaya ve süzgece uyan bilet yok.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Süzgeci temizle" }));
    expect(screen.getByLabelText("Bilet ara").value).toBe("");
    expect(screen.getByRole("button", { name: "Tümü (5)" }).getAttribute("aria-pressed")).toBe("true");
    expect(rowNames()).toHaveLength(5);
  });

  it("explains an event whose tickets are not there yet", async () => {
    await show(api([]));
    expect(screen.getByText(/Bu etkinlik için bilet bulunamadı/)).toBeTruthy();
    expect(screen.queryByLabelText("Bilet ara")).toBeNull();
  });

  it("offers a retry on the first failure and after a failed refresh keeps the data and its time", async () => {
    const failing = { listTickets: vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(structuredClone(TICKETS)) };
    await show(failing);
    expect(screen.getByText("Biletler alınamadı.")).toBeTruthy();
    expect(document.querySelector("[data-tile]")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(screen.queryByText("Biletler alınamadı.")).toBeNull();
    expect(screen.getByText("5 bilet.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Bilet ara"), { target: { value: "#2" } });
    failing.listTickets.mockRejectedValueOnce(new ApiError(500, { detail: "boom" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yenile" })));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Biletler yenilenemedi.");
    expect(alert.textContent).toMatch(/Gösterilen biletler \d{1,2} \S+ \d{2}:\d{2} verisi\./);
    expect(rowNames()).toEqual(["#2"]); // search kept, data kept
  });
});
