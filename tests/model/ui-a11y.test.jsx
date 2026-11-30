// @vitest-environment jsdom
// MODEL-13: the shared checkbox, textarea, table and button states, and axe on every
// component of packages/ui in every state. Colour contrast needs a real browser and is
// checked by the visual tests (tests/model/visual).
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Button,
  Card,
  CheckboxField,
  Notice,
  QrCode,
  SelectField,
  Table,
  TextAreaField,
  TextField,
  VisuallyHidden,
  colors,
  labelCells,
} from "../../packages/ui/src/index.js";

afterEach(cleanup);

const CSS = readFileSync(resolve(__dirname, "../../packages/ui/src/components.css"), "utf8");
const THEME = readFileSync(resolve(__dirname, "../../packages/ui/src/theme.css"), "utf8");

async function violations(root = document.body) {
  const result = await axe.run(root, {
    runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`);
}

describe("CheckboxField", () => {
  it("labels the box with its text and ties hint and error to it", () => {
    const onChange = vi.fn();
    render(
      <CheckboxField
        id="paid"
        label="Ödemeyi aldım."
        hint="Nakit veya havale."
        error="Onaylayın."
        checked={false}
        onChange={onChange}
        required
      />,
    );
    const box = screen.getByRole("checkbox", { name: /Ödemeyi aldım\./ });
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.getAttribute("aria-describedby")).toBe("paid-hint paid-error");
    expect(document.getElementById("paid-error").textContent).toBe("Onaylayın.");
    expect(box.required).toBe(true);
    fireEvent.click(screen.getByText("Ödemeyi aldım."));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(box.closest(".ct-check").classList.contains("ct-check--invalid")).toBe(true);
  });

  it("has no error wiring without an error, and needs a label", () => {
    render(<CheckboxField label="Yazdım." defaultChecked />);
    const box = screen.getByRole("checkbox", { name: "Yazdım." });
    expect(box.getAttribute("aria-invalid")).toBeNull();
    expect(box.getAttribute("aria-describedby")).toBeNull();
    expect(box.checked).toBe(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<CheckboxField />)).toThrow("label is required");
  });
});

describe("TextAreaField", () => {
  it("is a labelled multi-line control with hint and error", () => {
    render(<TextAreaField id="csv" label="CSV" hint="Bir satıra bir anahtar." error="Satır 3 hatalı." rows={6} />);
    const area = screen.getByRole("textbox", { name: "CSV" });
    expect(area.tagName).toBe("TEXTAREA");
    expect(area.rows).toBe(6);
    expect(area.getAttribute("aria-describedby")).toBe("csv-hint csv-error");
    expect(area.classList.contains("ct-field__control--multiline")).toBe(true);
  });
});

describe("Table", () => {
  function Sample(props) {
    return (
      <Table caption="Aşama süreleri" {...props}>
        <thead>
          <tr>
            <th scope="col">Aşama</th>
            <th scope="col">p50</th>
            <th scope="col">p95</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Okuma</th>
            <td>120 ms</td>
            <td>
              <strong>300 ms</strong>
            </td>
          </tr>
        </tbody>
      </Table>
    );
  }

  it("labels each data cell with its column and sets table roles", () => {
    render(<Sample />);
    const table = screen.getByRole("table", { name: "Aşama süreleri" });
    expect(table.className).toBe("ct-table ct-table--stack");
    const cells = within(table).getAllByRole("cell");
    expect(cells.map((c) => c.dataset.label)).toEqual(["p50", "p95"]);
    expect(within(table).getByRole("rowheader", { name: "Okuma" })).toBeTruthy();
    expect(within(table).getAllByRole("columnheader")).toHaveLength(3);
  });

  it("can hide the caption visually, skip stacking and align numbers", () => {
    render(<Sample captionHidden stack={false} numeric />);
    const table = screen.getByRole("table", { name: "Aşama süreleri" });
    expect(table.className).toBe("ct-table ct-table--numeric");
    expect(table.querySelector("caption").className).toBe("ct-visually-hidden");
    expect(table.querySelector("td").dataset.label).toBeUndefined();
  });

  it("labelCells works on any table, and again after rows change", () => {
    const { rerender } = render(<Sample />);
    rerender(
      <Table aria-label="Biletler">
        <thead>
          <tr>
            <th>Bilet</th>
            <th>Durum</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>#1</td>
            <td>Satıldı</td>
          </tr>
        </tbody>
      </Table>,
    );
    const table = screen.getByRole("table", { name: "Biletler" });
    expect([...table.querySelectorAll("td")].map((c) => c.dataset.label)).toEqual(["Bilet", "Durum"]);
    const plain = document.createElement("table");
    plain.innerHTML = "<thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody>";
    labelCells(plain);
    expect(plain.querySelector("td").dataset.label).toBe("A");
    expect(plain.getAttribute("role")).toBe("table");
  });
});

describe("Button states", () => {
  it("busy: aria-busy and disabled, so a second click does nothing", () => {
    const onClick = vi.fn();
    render(
      <Button busy onClick={onClick}>
        Atanıyor…
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Atanıyor…" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("link variant is still a button with a 44px target", () => {
    render(<Button variant="link">Etkinliği aç</Button>);
    const button = screen.getByRole("button", { name: "Etkinliği aç" });
    expect(button.className).toContain("ct-button--link");
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(CSS).toMatch(/\.ct-button--link \{[^}]*min-height: 44px/);
  });
});

describe("VisuallyHidden", () => {
  it("keeps text for screen readers only", () => {
    render(
      <p>
        12 <VisuallyHidden>bilet</VisuallyHidden>
      </p>,
    );
    expect(screen.getByText("bilet").className).toBe("ct-visually-hidden");
    expect(CSS).toMatch(/\.ct-visually-hidden \{[^}]*clip: rect\(0 0 0 0\)/);
  });
});

describe("styles", () => {
  it("honour reduced motion and Windows high contrast", () => {
    expect(THEME).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(THEME).toMatch(/@media \(forced-colors: active\)[^}]*outline-color: Highlight/);
    expect(CSS).toMatch(/@media \(forced-colors: active\)/);
  });

  it("set hints and errors at 15 px or more", () => {
    expect(CSS).toMatch(/\.ct-field__error \{\s*margin: 0;\s*font-size: 0\.9375rem;/);
  });

  it("give every control a 44px touch target and the checkbox a 24px box", () => {
    for (const selector of ["\\.ct-button", "\\.ct-field__control", "\\.ct-check__label", "\\.ct-notice__dismiss"]) {
      expect(CSS).toMatch(new RegExp(`${selector} \\{[^}]*min-height: 44px`));
    }
    expect(CSS).toMatch(/\.ct-check__box \{[^}]*width: 24px;[^}]*height: 24px/);
  });

  it("use only theme variables for colour, never a raw hex (except the scanner's black)", () => {
    const hex = [...CSS.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
    expect(hex).toEqual(["#000000"]);
    expect(Object.keys(colors).length).toBeGreaterThan(10);
  });
});

// --- axe on every component --------------------------------------------------------------

function Gallery({ invalid }) {
  const error = invalid ? "Bu alan gerekli." : undefined;
  return (
    <main>
      <h1>Bileşenler</h1>
      <Card title="Kart" footer="Alt bilgi">
        <Button>Birincil</Button>
        <Button variant="secondary">İkincil</Button>
        <Button variant="danger">Sil</Button>
        <Button variant="link">Bağlantı gibi</Button>
        <Button busy>Gönderiliyor…</Button>
        <Button disabled>Kapalı</Button>
        <Button size="lg" fullWidth>
          Büyük
        </Button>
      </Card>
      <Card title="Alanlar" headingLevel={2}>
        <TextField label="Etkinlik adı" hint="En az 3 harf." error={error} required defaultValue="" />
        <SelectField
          label="Durum"
          error={error}
          options={[
            { value: "a", label: "Taslak" },
            { value: "b", label: "Basıldı" },
          ]}
        />
        <TextAreaField label="CSV" hint="Bir satıra bir anahtar." error={error} defaultValue="" />
        <CheckboxField label="Ödemeyi aldım." hint="Nakit veya havale." error={error} />
      </Card>
      {["info", "success", "warning", "danger"].map((tone) => (
        <Notice key={tone} tone={tone} title={`Bildirim: ${tone}`} onDismiss={() => {}} dismissLabel="Kapat">
          Ayrıntı metni.
        </Notice>
      ))}
      <Table caption="Süreler" numeric>
        <thead>
          <tr>
            <th scope="col">Aşama</th>
            <th scope="col">p50</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Okuma</th>
            <td>120 ms</td>
          </tr>
        </tbody>
      </Table>
      <QrCode value="02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5" label="Bilet anahtarı" />
    </main>
  );
}

describe("axe finds nothing", () => {
  it.each([
    ["valid", false],
    ["with errors", true],
  ])("on every component, %s", async (_, invalid) => {
    render(<Gallery invalid={invalid} />);
    expect(await violations()).toEqual([]);
  });
});
