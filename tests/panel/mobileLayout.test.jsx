// @vitest-environment jsdom
// PANEL-03: phone layout. jsdom has no layout engine, so the rules that make the
// panel fit a 320 px screen are checked in the stylesheet itself, and the
// table cell labels they rely on are checked in the rendered DOM.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { Table as LabelledTable, labelCells } from "../../packages/ui/src/index.js";
import { QUIET, seededApi } from "./panelSetup.js";

afterEach(() => {
  cleanup();
  document.body.innerHTML = ""; // the plain-DOM tables below are not React's
});

const PANEL = resolve(__dirname, "../../apps/organizer-panel");
const CSS = readFileSync(resolve(PANEL, "src/app.css"), "utf8");
// MODEL-13: the stacking table is the shared ui Table; its rules live in packages/ui.
const UI_CSS = readFileSync(resolve(__dirname, "../../packages/ui/src/components.css"), "utf8");

/** The declarations of `selector` (outside or inside the phone media query). */
function rule(selector, { phone = false, css = CSS } = {}) {
  const source = phone ? css.slice(css.indexOf("@media (max-width: 600px)")) : css;
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`(?:^|[\\s,}])${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, "m"));
  if (!match) throw new Error(`no rule for ${selector}`);
  return match[1];
}

describe("table cells carry their column names", () => {
  function table() {
    document.body.innerHTML = `
      <table><caption>t</caption>
        <thead><tr><th>Bilet</th><th>Durum</th><th>Sahibi</th></tr></thead>
        <tbody>
          <tr><th scope="row">#1</th><td>Satıldı</td><td><code>02ab…</code></td></tr>
          <tr><th scope="row">#2</th><td>Boşta</td><td>—</td></tr>
        </tbody>
      </table>`;
    return document.querySelector("table");
  }

  it("labels every data cell with its header and keeps the row header unlabeled", () => {
    const t = table();
    labelCells(t);
    const cells = [...t.querySelectorAll("tbody td")].map((td) => td.dataset.label);
    expect(cells).toEqual(["Durum", "Sahibi", "Durum", "Sahibi"]);
    expect(t.querySelector("tbody th").dataset.label).toBeUndefined();
  });

  it("sets explicit table roles, so a block layout keeps the table semantics", () => {
    const t = table();
    labelCells(t);
    expect(t.getAttribute("role")).toBe("table");
    expect([...t.querySelectorAll("thead, tbody")].map((g) => g.getAttribute("role"))).toEqual([
      "rowgroup",
      "rowgroup",
    ]);
    expect([...t.querySelectorAll("thead th")].every((th) => th.getAttribute("role") === "columnheader")).toBe(true);
    expect(t.querySelector("tbody th").getAttribute("role")).toBe("rowheader");
    expect([...t.querySelectorAll("td")].every((td) => td.getAttribute("role") === "cell")).toBe(true);
  });

  it("relabels rows added after the first render", async () => {
    function Rows({ n }) {
      return (
        <LabelledTable aria-label="Liste">
          <thead>
            <tr>
              <th>A</th>
              <th>B</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: n }, (_, i) => (
              <tr key={i}>
                <td>{i}</td>
                <td>x</td>
              </tr>
            ))}
          </tbody>
        </LabelledTable>
      );
    }
    const { rerender } = render(<Rows n={1} />);
    rerender(<Rows n={3} />);
    const labels = [...document.querySelectorAll("td")].map((td) => td.dataset.label);
    expect(labels).toEqual(["A", "B", "A", "B", "A", "B"]);
    expect(screen.getByRole("table", { name: "Liste" }).className).toBe("ct-table ct-table--stack");
  });

  it("labels the cells of every table the panel shows", async () => {
    const { api } = await seededApi();
    render(<App api={api} {...QUIET} />);
    await act(async () => {});
    const detail = screen.getByRole("region", { name: "Etkinlik detayı" });
    const select = within(detail).getByLabelText("Etkinlik");
    fireEvent.change(select, { target: { value: [...select.options].find((o) => /Bahar/.test(o.text)).value } });
    await waitFor(() => expect(within(detail).getAllByRole("row").length).toBeGreaterThan(2));
    const tables = document.querySelectorAll("table");
    expect(tables.length).toBeGreaterThanOrEqual(2); // event list and the event's tickets
    for (const t of tables) {
      expect(t.classList.contains("panel__table")).toBe(true);
      expect(t.classList.contains("ct-table--stack")).toBe(true);
      const headers = [...t.querySelectorAll("thead th")].map((th) => th.textContent.trim());
      for (const row of t.querySelectorAll("tbody tr")) {
        [...row.children].forEach((cell, i) => {
          if (cell.tagName === "TD") expect(cell.dataset.label).toBe(headers[i]);
        });
      }
    }
  });
});

describe("the stylesheet fits a phone", () => {
  it("turns table rows into cards that show each cell's label", () => {
    const ui = { phone: true, css: UI_CSS };
    expect(rule(".ct-table--stack td[data-label]::before", ui)).toContain("content: attr(data-label)");
    expect(rule(".ct-table--stack td[data-label] > *", ui)).toContain("grid-column: 2");
  });

  it("hides the header row only visually (screen readers keep the headers)", () => {
    const thead = rule(".ct-table--stack thead", { phone: true, css: UI_CSS });
    expect(thead).not.toContain("display: none");
    expect(thead).toContain("clip: rect(0 0 0 0)");
  });

  it("never lets a long option, key or txid widen the page", () => {
    expect(rule(".panel__main")).toContain("grid-template-columns: minmax(0, 1fr)");
    for (const grid of [".panel__mint", ".panel__resale", ".panel__detail", ".panel__lost", ".flagged__list"]) {
      expect(rule(grid), grid).toBeTruthy();
    }
    expect(CSS).toMatch(/\.flagged__list \{\s*grid-template-columns: minmax\(0, 1fr\);/);
    expect(rule(".panel")).toContain("overflow-wrap: anywhere");
    expect(rule(".panel textarea")).toContain("max-width: 100%");
  });

  it("wraps toolbars and button rows instead of overflowing", () => {
    expect(rule(".panel__events-toolbar")).toContain("flex-wrap: wrap");
    expect(rule(".panel__actions")).toContain("flex-wrap: wrap");
    expect(rule(".panel__summary", { phone: true })).toContain("grid-template-columns: 1fr");
  });

  it("keeps touch targets at least 44 px and respects notches", () => {
    expect(rule(".panel__nav a")).toContain("min-height: 44px");
    expect(rule(".panel__file")).toContain("min-height: 44px");
    expect(rule(".panel")).toContain("env(safe-area-inset-left)");
  });

  it("keeps card headings clear of the sticky section bar", () => {
    expect(rule(".panel__nav")).toContain("position: sticky");
    expect(rule(".panel__main > .ct-card")).toContain("scroll-margin-top");
  });

  it("declares a mobile viewport", () => {
    const html = readFileSync(resolve(PANEL, "index.html"), "utf8");
    expect(html).toContain('name="viewport" content="width=device-width, initial-scale=1.0"');
    expect(html).not.toMatch(/user-scalable=no|maximum-scale=1/); // zoom must stay possible
  });
});
