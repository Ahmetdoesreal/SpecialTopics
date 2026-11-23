// @vitest-environment jsdom
// MODEL-15: the report screen on the load-test dataset (3 events x 300 tickets).
// The fixture is report.json of `python -m campus_tickets_model.loadtest`;
// tests/model/test_loadtest.py keeps it equal to the generator's output.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../apps/reports/src/App.jsx";
import { checkinsFor, formatPercent, totals } from "../../apps/reports/src/data/report.js";

const here = dirname(fileURLToPath(import.meta.url));
const LOAD = JSON.parse(readFileSync(resolve(here, "fixtures/load_report.json"), "utf8"));
const NOW = Date.parse(LOAD.generated_at);

afterEach(cleanup);

describe("load-test report", () => {
  it("has three full events", () => {
    expect(LOAD.events.map((e) => [e.capacity, e.minted])).toEqual([
      [300, 300],
      [300, 300],
      [300, 300],
    ]);
  });

  it("renders the headline figures for 900 tickets", () => {
    const started = performance.now();
    render(<App report={LOAD} />);
    const elapsed = performance.now() - started;
    const tile = (name) => document.querySelector(`[data-tile="${name}"] dd`).textContent;
    expect(tile("events")).toBe("3");
    expect(tile("minted")).toBe("900");
    const sums = totals(LOAD, NOW);
    expect(tile("transferred")).toBe(String(sums.transferred));
    expect(tile("attendance")).toBe(formatPercent(sums.attendance));
    expect(elapsed).toBeLessThan(2000); // generous: jsdom on a slow CI runner
  });

  it("lists every event in the table view", () => {
    render(<App report={LOAD} />);
    const card = screen.getByRole("region", { name: "Etkinlik başına biletler" });
    fireEvent.click(within(card).getByRole("button", { name: "Tablo" }));
    const rows = within(within(card).getByRole("table")).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent).sort()).toEqual(
      LOAD.events.map((e) => e.name).sort(),
    );
  });

  it("offers hourly check-ins only for events with entries", () => {
    render(<App report={LOAD} />);
    const card = screen.getByRole("region", { name: "Saatlik check-in" });
    const options = [...within(card).getByLabelText("Etkinlik").options].map((o) => o.textContent);
    const withEntries = LOAD.events.filter((e) => checkinsFor(LOAD, e.event_id).length > 0);
    expect(options.sort()).toEqual(withEntries.map((e) => e.name).sort());
    expect(options).not.toContain(LOAD.events[2].name); // the upcoming event has no entries yet
  });
});
