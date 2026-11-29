// @vitest-environment jsdom
// PANEL-07: event list with status badges.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { EventList } from "../../apps/organizer-panel/src/events/EventList.jsx";
import {
  EVENT_STATUSES,
  STATUS_HINTS,
  STATUS_LABELS,
  countByStatus,
  formatEventRange,
  statusLabel,
} from "../../apps/organizer-panel/src/events/eventStatus.js";
import { StatusBadge } from "../../apps/organizer-panel/src/events/StatusBadge.jsx";
import { useEvents } from "../../apps/organizer-panel/src/events/useEvents.js";
import { assertValid, openapi, validateEvent } from "./contract.js";

afterEach(cleanup);

function event(id, status, extra = {}) {
  return {
    id,
    name: id.replace(/-/g, " "),
    starts_at: "2027-05-14T15:00:00Z",
    ends_at: "2027-05-14T20:00:00Z",
    capacity: 300,
    price: 25000,
    currency: "TRY",
    resale_cap: 20000,
    status,
    max_transfers: 3,
    mint_txid: status === "draft" ? null : "ab".repeat(32),
    ...extra,
  };
}

const EVENTS = [
  event("kis-konseri", "finished", { starts_at: "2027-01-20T17:30:00Z", ends_at: "2027-01-20T21:00:00Z" }),
  event("bahar-senligi", "minted"),
  event("yaz-festivali", "minting", { starts_at: "2027-07-01T16:00:00Z", ends_at: "2027-07-02T02:00:00Z" }),
  event("guz-gecesi", "draft", { starts_at: "2027-10-10T17:00:00Z", ends_at: "2027-10-10T22:00:00Z", price: 0 }),
];

describe("eventStatus", () => {
  it("labels and explains every contract status", () => {
    expect(EVENT_STATUSES).toEqual(openapi.components.schemas.Event.allOf[1].properties.status.enum);
    for (const status of EVENT_STATUSES) {
      expect(STATUS_LABELS[status]).toBeTruthy();
      expect(STATUS_HINTS[status]).toBeTruthy();
    }
    expect(statusLabel("unknown")).toBe("unknown");
  });

  it("formats an event's time range in Istanbul time", () => {
    expect(formatEventRange("2027-05-14T15:00:00Z", "2027-05-14T20:00:00Z")).toMatch(/14 May 2027 18:00 – 23:00$/);
    expect(formatEventRange("2027-07-01T16:00:00Z", "2027-07-02T02:00:00Z")).toMatch(
      /1 Tem 2027 19:00 – 2 Tem 2027 05:00$/,
    );
    // Days are Istanbul days: same UTC date can cross midnight there, and vice versa.
    expect(formatEventRange("2027-05-14T20:30:00Z", "2027-05-14T23:30:00Z")).toMatch(
      /14 May 2027 23:30 – 15 May 2027 02:30$/,
    );
    expect(formatEventRange("2027-05-13T22:00:00Z", "2027-05-14T03:00:00Z")).toMatch(/14 May 2027 01:00 – 06:00$/);
    expect(formatEventRange("x", "2027-05-14T20:00:00Z")).toBe("");
  });

  it("counts events per status", () => {
    expect(countByStatus(EVENTS)).toEqual({ draft: 1, minting: 1, minted: 1, finished: 1 });
    expect(countByStatus([])).toEqual({ draft: 0, minting: 0, minted: 0, finished: 0 });
  });

  it("fixtures match the contract", () => {
    EVENTS.forEach((item) => assertValid(validateEvent, item));
  });
});

describe("StatusBadge", () => {
  it.each(EVENT_STATUSES)("shows %s as text with a status class", (status) => {
    const { container } = render(<StatusBadge status={status} />);
    const badge = container.querySelector(".panel__badge");
    expect(badge.textContent).toBe(STATUS_LABELS[status]);
    expect(badge.className).toContain(`panel__badge--${status}`);
    expect(badge.dataset.status).toBe(status);
    expect(Boolean(badge.querySelector(".panel__badge-dot"))).toBe(status === "minting");
  });
});

describe("EventList", () => {
  const props = (extra = {}) => ({ status: "ready", events: EVENTS, error: null, refresh: vi.fn(), ...extra });
  const rows = () => screen.getAllByRole("row").slice(1);

  it("shows one row per event in API order with date, tickets, price and badge", () => {
    render(<EventList {...props()} />);
    expect(rows().map((row) => row.dataset.eventId)).toEqual(EVENTS.map((e) => e.id));
    const spring = within(rows()[1]);
    expect(spring.getByRole("rowheader").textContent).toBe("bahar senligibahar-senligi");
    expect(spring.getByText("300")).toBeTruthy();
    expect(spring.getByText("250.00 TRY")).toBeTruthy();
    expect(spring.getByText("Biletler hazır")).toBeTruthy();
    expect(spring.getByText(STATUS_HINTS.minted)).toBeTruthy();
    expect(within(rows()[3]).getByText("0.00 TRY")).toBeTruthy();
  });

  it("filters by status with counts", () => {
    render(<EventList {...props()} />);
    const select = screen.getByLabelText("Durum");
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Tümü (4)",
      "Taslak (1)",
      "Mint ediliyor (1)",
      "Biletler hazır (1)",
      "Bitti (1)",
    ]);
    fireEvent.change(select, { target: { value: "minting" } });
    expect(rows().map((row) => row.dataset.eventId)).toEqual(["yaz-festivali"]);
    fireEvent.change(select, { target: { value: "all" } });
    expect(rows()).toHaveLength(4);
  });

  it("says when a filter matches nothing and when there are no events", () => {
    const { rerender } = render(<EventList {...props({ events: [EVENTS[0]] })} />);
    fireEvent.change(screen.getByLabelText("Durum"), { target: { value: "draft" } });
    expect(screen.getByText(/Süzgeçlere uyan etkinlik yok/)).toBeTruthy(); // PANEL-09 wording
    rerender(<EventList {...props({ events: [] })} />);
    fireEvent.change(screen.getByLabelText("Durum"), { target: { value: "all" } });
    expect(screen.getByText(/Henüz etkinlik yok/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows loading and errors, and refreshes on request", () => {
    const refresh = vi.fn();
    const { rerender } = render(<EventList {...props({ status: "loading", events: [], refresh })} />);
    expect(screen.getByRole("status").textContent).toMatch(/yükleniyor/);
    rerender(<EventList {...props({ status: "error", error: new Error("boom"), refresh })} />);
    // PANEL-09: a failed refresh says the list on screen is the last one received.
    expect(screen.getByRole("alert").textContent).toMatch(/Liste yenilenemedi; son alınan liste gösteriliyor.*boom/);
    expect(rows()).toHaveLength(4); // last good list stays visible
    fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("useEvents", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function Probe({ api, pollMs }) {
    const { status, events } = useEvents(api, { pollMs });
    return <output>{`${status}:${events.map((e) => e.status).join(",")}`}</output>;
  }
  const text = () => screen.getByRole("status").textContent;

  it("polls only while an event is minting", async () => {
    let current = [event("a", "minting")];
    const api = { listEvents: vi.fn(async () => structuredClone(current)) };
    render(<Probe api={api} pollMs={500} />);
    await act(async () => {});
    expect(text()).toBe("ready:minting");
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(api.listEvents).toHaveBeenCalledTimes(2);
    current = [event("a", "minted")];
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(text()).toBe("ready:minted");
    const calls = api.listEvents.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(api.listEvents).toHaveBeenCalledTimes(calls);
  });

  it("keeps the last list when a reload fails", async () => {
    const api = { listEvents: vi.fn().mockResolvedValueOnce([event("a", "minting")]).mockRejectedValue(new Error("x")) };
    render(<Probe api={api} pollMs={500} />);
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(text()).toBe("error:minting");
  });
});

describe("App", () => {
  it("lists existing events on load", async () => {
    const api = createMockApi();
    const { name, starts_at, ends_at, capacity, price, currency, resale_cap } = EVENTS[1];
    await api.createEvent({ name, starts_at, ends_at, capacity, price, currency, resale_cap });
    render(<App api={api} />);
    await act(async () => {});
    const region = screen.getByRole("region", { name: "Etkinlikler" });
    expect(within(region).getByText("bahar-senligi")).toBeTruthy();
    expect(within(region).getByText("Taslak")).toBeTruthy();
  });
});
