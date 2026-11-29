// @vitest-environment jsdom
// PANEL-08: event detail with sold, transferred and used tickets, live from GET /tickets.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventDetail } from "../../apps/organizer-panel/src/events/EventDetail.jsx";
import {
  filterTickets,
  sortTickets,
  summarizeTickets,
} from "../../apps/organizer-panel/src/events/ticketSummary.js";
import { ApiError } from "../../apps/organizer-panel/src/api/mockApi.js";

const MINT = "ab".repeat(32);
const KEY = "02" + "11".repeat(32);
const SPRING = { id: "spring", name: "Bahar", status: "minted", capacity: 6 };
const JAZZ = { id: "jazz", name: "Caz", status: "minted", capacity: 2 };
const DRAFT = { id: "draft", name: "Taslak", status: "draft", capacity: 5 };

function ticket(vout, status, extra = {}) {
  return {
    id: `${MINT}:${vout}`,
    event_id: "spring",
    outpoint: status === "unassigned" ? `${MINT}:${vout}` : `${"cd".repeat(32)}:${vout}`,
    status,
    holder_pubkey: status === "unassigned" ? null : KEY,
    transfer_count: 0,
    checked_in_at: null,
    ...extra,
  };
}

const TICKETS = [
  ticket(0, "used", { transfer_count: 1, checked_in_at: "2027-05-14T18:10:00Z" }),
  ticket(1, "used"),
  ticket(2, "assigned", { transfer_count: 2 }),
  ticket(3, "assigned"),
  ticket(4, "unassigned"),
  ticket(5, "void"),
];

describe("ticketSummary", () => {
  it("counts sold, transferred, used and the turnout", () => {
    expect(summarizeTickets(TICKETS, SPRING)).toEqual({
      capacity: 6,
      minted: 6,
      sold: 4,
      transferred: 2,
      used: 2,
      unassigned: 1,
      void: 1,
      turnout: 0.5,
    });
    expect(summarizeTickets([], null)).toMatchObject({ minted: 0, turnout: null, capacity: null });
  });

  it("filters and sorts used, sold, club, void", () => {
    expect(filterTickets(TICKETS, "transferred").map((t) => t.id.at(-1))).toEqual(["0", "2"]);
    expect(filterTickets(TICKETS, "nope")).toHaveLength(6);
    const shuffled = [TICKETS[5], TICKETS[3], TICKETS[0], TICKETS[4], TICKETS[1]];
    expect(sortTickets(shuffled).map((t) => t.status)).toEqual(["used", "used", "assigned", "unassigned", "void"]);
  });
});

describe("EventDetail", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function fakeApi(byEvent = { spring: TICKETS, jazz: [] }) {
    return { listTickets: vi.fn(async ({ event_id }) => structuredClone(byEvent[event_id] ?? [])) };
  }

  async function show(api, events = [SPRING, JAZZ, DRAFT], pollMs = 5000) {
    render(<EventDetail api={api} events={events} pollMs={pollMs} explorer={null} />);
    await act(async () => {});
  }

  const tile = (key) => document.querySelector(`[data-tile="${key}"] dd`).textContent.replace(/\s/g, "");

  it("needs a minted event", async () => {
    await show(fakeApi(), [DRAFT]);
    expect(screen.getByText(/Biletleri basılmış bir etkinlik yok/)).toBeTruthy();
  });

  it("shows counts and every ticket of the first minted event", async () => {
    const api = fakeApi();
    await show(api);
    expect(api.listTickets).toHaveBeenCalledWith({ event_id: "spring" });
    expect([tile("minted"), tile("sold"), tile("transferred"), tile("used"), tile("turnout")]).toEqual([
      "6",
      "4",
      "2",
      "2",
      "%50",
    ]);
    expect(screen.getByText(/Kapasite 6 · 1 bilet atanmayı bekliyor · 1 bilet geçersiz/)).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Bahar biletleri" })).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.dataset.status)).toEqual(["used", "used", "assigned", "assigned", "unassigned", "void"]);
    expect(within(rows[0]).getByText("#1").getAttribute("title")).toBe(`${MINT}:0`);
    expect(within(rows[0]).getByText("Kullanıldı")).toBeTruthy();
    expect(within(rows[0]).getByText(/02111…|021111…/)).toBeTruthy();
    expect(within(rows[0]).getByText(/14 May/).getAttribute("dateTime")).toBe("2027-05-14T18:10:00Z");
    expect(within(rows[4]).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("filters the table", async () => {
    await show(fakeApi());
    const button = screen.getByRole("button", { name: "Devredilen (2)" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["#1", "#3"]);
    fireEvent.click(screen.getByRole("button", { name: "Kullanılan (2)" }));
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(3);
  });

  it("switches events and resets the filter", async () => {
    const api = fakeApi();
    await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Satılan (4)" }));
    await act(async () => fireEvent.change(screen.getByLabelText("Etkinlik"), { target: { value: "jazz" } }));
    expect(api.listTickets).toHaveBeenLastCalledWith({ event_id: "jazz" });
    expect(tile("minted")).toBe("0");
    expect(tile("turnout")).toBe("—");
    // PANEL-09: an event with no tickets says so instead of showing empty filters.
    expect(screen.queryByRole("group", { name: "Bilet süzgeci" })).toBeNull();
    expect(screen.getByText(/Bu etkinlik için bilet bulunamadı/)).toBeTruthy();
    await act(async () => fireEvent.change(screen.getByLabelText("Etkinlik"), { target: { value: "spring" } }));
    expect(screen.getByRole("button", { name: "Tümü (6)" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("polls while shown, so a gate entry appears without a refresh", async () => {
    const live = { spring: TICKETS.map((t) => ({ ...t })), jazz: [] };
    const api = fakeApi(live);
    await show(api);
    expect(tile("used")).toBe("2");
    live.spring[2] = { ...live.spring[2], status: "used", checked_in_at: "2027-05-14T18:30:00Z" };
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(tile("used")).toBe("3");
    expect(api.listTickets).toHaveBeenCalledTimes(2);
  });

  it("explains a failure and keeps the last numbers", async () => {
    const api = fakeApi();
    await show(api);
    api.listTickets.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yenile" })));
    expect(screen.getByText("Biletler yenilenemedi.")).toBeTruthy(); // PANEL-09: the data on screen is older
    expect(tile("sold")).toBe("4");
  });

  it("shows a server error for the first load", async () => {
    const api = { listTickets: vi.fn().mockRejectedValue(new ApiError(500, { title: "Boom" })) };
    await show(api);
    expect(screen.getByText("Biletler alınamadı.")).toBeTruthy();
    expect(document.querySelector("[data-tile]")).toBeNull();
  });
});
