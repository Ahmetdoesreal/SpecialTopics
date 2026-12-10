// @vitest-environment jsdom
// MODEL-08: report screen and charts on sample data.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../apps/reports/src/App.jsx";
import { ColumnChart } from "../../apps/reports/src/charts/ColumnChart.jsx";
import { columnPath, yScale } from "../../apps/reports/src/charts/geometry.js";
import { GroupedColumnChart } from "../../apps/reports/src/charts/GroupedColumnChart.jsx";
import { SERIES_COLORS } from "../../apps/reports/src/charts/palette.js";
import {
  METRICS,
  checkinsFor,
  eventsByDate,
  formatPercent,
  niceTicks,
  totals,
} from "../../apps/reports/src/data/report.js";
import { SAMPLE_REPORT } from "../../apps/reports/src/data/sample.js";

afterEach(cleanup);

const AT = Date.parse(SAMPLE_REPORT.generated_at);
const pct = (s) => s.replace(/\s/g, ""); // Intl may put a narrow space after "%"

function report(events, checkins = []) {
  return { generated_at: "2027-05-21T09:00:00Z", events, checkins_by_hour: checkins };
}

function ev(id, starts_at, minted, transferred, used) {
  return { event_id: id, name: id, starts_at, capacity: minted, minted, transferred, used };
}

// --- Sample data -----------------------------------------------------------------

describe("sample report", () => {
  it("is internally consistent", () => {
    const ids = new Set(SAMPLE_REPORT.events.map((e) => e.event_id));
    expect(ids.size).toBe(SAMPLE_REPORT.events.length);
    for (const e of SAMPLE_REPORT.events) {
      expect(e.minted).toBeLessThanOrEqual(e.capacity);
      expect(e.used).toBeLessThanOrEqual(e.minted);
      expect(e.transferred).toBeLessThanOrEqual(e.minted);
      const hourly = checkinsFor(SAMPLE_REPORT, e.event_id).reduce((n, r) => n + r.count, 0);
      // Every used ticket was checked in once, in some hour.
      expect(hourly).toBe(e.used);
    }
    for (const row of SAMPLE_REPORT.checkins_by_hour) expect(ids.has(row.event_id)).toBe(true);
  });

  it("future events have no check-ins", () => {
    for (const e of SAMPLE_REPORT.events.filter((e) => Date.parse(e.starts_at) > AT)) {
      expect(e.used).toBe(0);
    }
  });
});

// --- Helpers ----------------------------------------------------------------------

describe("report helpers", () => {
  it("totals; attendance only over events that have started", () => {
    const r = report([
      ev("past", "2027-05-01T10:00:00Z", 100, 10, 80),
      ev("future", "2027-06-01T10:00:00Z", 300, 5, 0),
    ]);
    expect(totals(r, AT)).toEqual({
      events: 2,
      minted: 400,
      transferred: 15,
      used: 80,
      attendance: 0.8,
    });
    expect(totals(report([ev("f", "2027-06-01T10:00:00Z", 10, 0, 0)]), AT).attendance).toBe(null);
    expect(formatPercent(null)).toBe("—");
    expect(pct(formatPercent(0.86))).toBe("%86");
  });

  it("sorts without mutating", () => {
    const r = report([ev("b", "2027-05-02T00:00:00Z", 1, 0, 0), ev("a", "2027-05-01T00:00:00Z", 1, 0, 0)]);
    expect(eventsByDate(r).map((e) => e.event_id)).toEqual(["a", "b"]);
    expect(r.events[0].event_id).toBe("b");
    const rows = [
      { event_id: "a", hour: "2027-05-01T11:00:00Z", count: 1 },
      { event_id: "b", hour: "2027-05-01T09:00:00Z", count: 1 },
      { event_id: "a", hour: "2027-05-01T10:00:00Z", count: 2 },
    ];
    expect(checkinsFor(report([], rows), "a").map((r) => r.count)).toEqual([2, 1]);
  });

  it.each([
    [0, [0, 1]],
    [1, [0, 1]],
    [2, [0, 1, 2]],
    [3, [0, 1, 2, 3]],
    [7, [0, 2, 4, 6, 8]],
    [104, [0, 50, 100, 150]],
    [300, [0, 100, 200, 300]],
    [1234, [0, 500, 1000, 1500]],
  ])("niceTicks(%i)", (max, ticks) => {
    expect(niceTicks(max)).toEqual(ticks);
  });

  it("columns: rounded data end, square baseline, nothing for zero", () => {
    expect(columnPath(10, 20, 24, 100)).toBe(
      "M10,120 V24 A4,4 0 0 1 14,20 H30 A4,4 0 0 1 34,24 V120 Z",
    );
    expect(columnPath(0, 98, 24, 2)).toContain("A2,2"); // radius shrinks for short bars
    expect(columnPath(0, 0, 24, 0)).toBe("");
    const y = yScale(200, 100);
    expect([y(0), y(100), y(200)]).toEqual([100, 50, 0]);
  });

  it("series colours stay fixed per metric", () => {
    expect(METRICS.map((m) => SERIES_COLORS[m])).toEqual(["#338ced", "#e76624", "#00a888"]);
  });
});

// --- Charts -----------------------------------------------------------------------

const SERIES = [
  { key: "minted", label: "Üretilen", color: SERIES_COLORS.minted },
  { key: "used", label: "Kullanılan", color: SERIES_COLORS.used },
];

describe("GroupedColumnChart", () => {
  const groups = [
    { key: "g1", label: "Bir", values: { minted: 100, used: 40 } },
    { key: "g2", label: "İki", values: { minted: 50, used: 0 } },
  ];

  it("draws one column per series per group, coloured by series, with a legend", () => {
    const { container } = render(<GroupedColumnChart title="t" groups={groups} series={SERIES} />);
    const legend = screen.getByRole("list", { name: "Gösterge" });
    expect(within(legend).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Üretilen",
      "Kullanılan",
    ]);
    const marks = container.querySelectorAll("path[data-series]");
    expect(marks).toHaveLength(4);
    for (const mark of marks) {
      expect(mark.getAttribute("fill")).toBe(SERIES_COLORS[mark.dataset.series]);
    }
    // The taller value draws the taller column; zero draws nothing.
    const g1 = container.querySelector('[data-group="g1"]');
    const [m, u] = g1.querySelectorAll("path");
    const top = (p) => Number(p.getAttribute("d").split(" ")[1].slice(1));
    expect(top(m)).toBeLessThan(top(u));
    expect(container.querySelector('[data-group="g2"] [data-series="used"]').getAttribute("d")).toBe("");
  });

  it("columns are at most 24 px and 2 px apart", () => {
    const { container } = render(
      <GroupedColumnChart title="t" groups={groups.slice(0, 1)} series={SERIES} />,
    );
    const hits = container.querySelectorAll(".chart__hit");
    const widths = [...hits].map((h) => Number(h.getAttribute("width")) - 2);
    expect(Math.max(...widths)).toBeLessThanOrEqual(24);
    const [a, b] = [...hits].map((h) => Number(h.getAttribute("x")) + 1);
    expect(b - a - widths[0]).toBe(2);
  });

  it("shows a tooltip with every series on hover and on keyboard focus", () => {
    render(<GroupedColumnChart title="t" groups={groups} series={SERIES} />);
    expect(screen.queryByRole("status")).toBeNull();
    const target = screen.getByLabelText("Bir, Kullanılan: 40");
    fireEvent.mouseEnter(target);
    const tip = screen.getByRole("status");
    expect(tip.textContent).toContain("Bir");
    expect(tip.textContent).toContain("Üretilen100");
    expect(tip.querySelector(".is-active").textContent).toContain("Kullanılan40");
    fireEvent.blur(target);
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.focus(screen.getByLabelText("İki, Üretilen: 50"));
    expect(screen.getByRole("status").textContent).toContain("İki");
  });
});

describe("ColumnChart", () => {
  const points = [
    { key: "a", label: "16:00", value: 18 },
    { key: "b", label: "17:00", value: 96 },
    { key: "c", label: "18:00", value: 104 },
  ];

  it("single series: no legend, only the peak is labelled", () => {
    const { container } = render(<ColumnChart title="t" points={points} valueLabel="check-in" />);
    expect(screen.queryByRole("list", { name: "Gösterge" })).toBeNull();
    const labels = [...container.querySelectorAll(".chart__value")].map((t) => t.textContent);
    expect(labels).toEqual(["104"]);
    expect(screen.getByRole("img", { name: "t" })).toBeTruthy();
    fireEvent.mouseEnter(screen.getByLabelText("17:00: 96 check-in"));
    expect(screen.getByRole("status").textContent).toContain("check-in96");
  });

  it("handles an empty series", () => {
    const { container } = render(<ColumnChart title="t" points={[]} valueLabel="x" />);
    expect(container.querySelectorAll("path")).toHaveLength(0);
    expect(container.querySelector(".chart__value")).toBeNull();
  });
});

// --- Screen ----------------------------------------------------------------------

describe("report screen", () => {
  it("shows the totals from the sample data", () => {
    render(<App />);
    const tile = (name) => document.querySelector(`[data-tile="${name}"] dd`).textContent;
    expect(tile("events")).toBe("4");
    expect(tile("minted")).toBe("750");
    expect(tile("transferred")).toBe("77");
    expect(pct(tile("attendance"))).toBe("%86"); // 430 used of 500 minted for past events
    expect(screen.getByText(/Örnek veri/)).toBeTruthy();
  });

  it("toggles each chart to a table with the same numbers", () => {
    render(<App />);
    const card = screen.getByRole("region", { name: "Etkinlik başına biletler" });
    expect(within(card).getByRole("img")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Tablo" }));
    const table = within(card).getByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual([
      "Akustik Akşam",
      "Caz Gecesi",
      "Bahar Şenliği 2027",
      "Mezuniyet Konseri",
    ]);
    const bahar = within(rows[2]).getAllByRole("cell").map((c) => c.textContent);
    expect(bahar.slice(1, 4)).toEqual(["300", "41", "262"]);
    expect(pct(bahar[4])).toBe("%87");
    expect(within(rows[3]).getAllByRole("cell").at(-1).textContent).toBe("—"); // not yet held
    const back = within(card).getByRole("button", { name: "Grafik" });
    expect(back.getAttribute("aria-pressed")).toBe("true");
  });

  it("hourly chart follows the selected event", () => {
    const { container } = render(<App />);
    const card = screen.getByRole("region", { name: "Saatlik check-in" });
    const select = within(card).getByLabelText("Etkinlik");
    // Only events with check-ins are offered; the latest one is selected.
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Akustik Akşam",
      "Caz Gecesi",
      "Bahar Şenliği 2027",
    ]);
    const bars = () => [...card.querySelectorAll("path[data-value]")].map((p) => p.dataset.value);
    expect(bars()).toEqual(["18", "96", "104", "31", "13"]);
    fireEvent.change(select, { target: { value: SAMPLE_REPORT.events[1].event_id } });
    expect(bars()).toEqual(["22", "61", "14"]);
    expect(within(card).getByText("22 Nisan 2027")).toBeTruthy();
    // Hours are shown in Istanbul time (UTC+3).
    expect(container.textContent).toContain("19:00");
  });

  it("an empty report renders without the hourly card", () => {
    render(<App report={report([])} />);
    expect(screen.queryByRole("region", { name: "Saatlik check-in" })).toBeNull();
    expect(document.querySelector('[data-tile="attendance"] dd').textContent).toBe("—");
  });
});
