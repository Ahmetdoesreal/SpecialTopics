// @vitest-environment jsdom
// PANEL-03: the whole panel passes axe (WCAG 2.2 AA + best practices) in every state,
// and a keyboard user can skip to the content or jump to any card.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App, SECTIONS } from "../../apps/organizer-panel/src/App.jsx";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { QUIET, axeViolations, seededApi } from "./panelSetup.js";

afterEach(cleanup);

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function card(name) {
  return screen.getByRole("region", { name });
}

function chooseEvent(region, label) {
  const select = within(region).getByLabelText("Etkinlik");
  const option = [...select.options].find((o) => o.textContent.includes(label));
  fireEvent.change(select, { target: { value: option.value } });
}

// The whole panel rendered and scanned by axe: up to ~5 s each on a slow machine,
// so they get more than vitest's 5 s default.
describe("axe finds nothing", { timeout: 15_000 }, () => {
  it("on an empty panel", async () => {
    render(<App api={createMockApi()} {...QUIET} />);
    await settle();
    expect(await axeViolations()).toEqual([]);
  });

  it("with the organizer key card of the real API", async () => {
    const fetch = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    render(<App apiUrl="https://api.example/api" fetch={fetch} {...QUIET} />);
    await settle();
    expect(screen.getByRole("region", { name: "Organizatör anahtarı" })).toBeTruthy();
    expect(await axeViolations()).toEqual([]);
  });

  it("with form errors shown", async () => {
    render(<App api={createMockApi()} {...QUIET} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Etkinliği oluştur" }));
    await settle();
    expect(screen.getAllByText(/zorunlu|gerekli|girin/i).length).toBeGreaterThan(0);
    expect(await axeViolations()).toEqual([]);
  });

  it("with events, tickets, mint, resale, assignment and lost-ticket forms filled in", async () => {
    const { api } = await seededApi();
    render(<App api={api} {...QUIET} />);
    await settle();
    chooseEvent(card("Etkinlik detayı"), "Bahar");
    chooseEvent(card("Bilet mint"), "Caz");
    chooseEvent(card("Yeniden satış kuralı"), "Caz");
    chooseEvent(card("Bilet atama"), "Bahar");
    chooseEvent(card("Kayıp bilet"), "Bahar");
    await settle();
    await waitFor(() => expect(within(card("Etkinlik detayı")).getAllByRole("row").length).toBeGreaterThan(2));
    expect(await axeViolations()).toEqual([]);
  });
});

describe("keyboard navigation", () => {
  it("starts with a skip link to the main content", async () => {
    render(<App api={createMockApi()} {...QUIET} />);
    await settle();
    const links = screen.getAllByRole("link");
    expect(links[0].textContent).toBe("İçeriğe geç");
    const target = document.querySelector(links[0].getAttribute("href"));
    expect(target.tagName).toBe("MAIN");
    expect(target.getAttribute("tabindex")).toBe("-1"); // focusable when the link is followed
  });

  it("has a section bar whose links lead to every card's heading", async () => {
    render(<App api={createMockApi()} {...QUIET} />);
    await settle();
    const nav = screen.getByRole("navigation", { name: "Bölümler" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(SECTIONS.map(([id]) => `#${id}`));
    for (const link of links) {
      const section = document.querySelector(link.getAttribute("href"));
      expect(section?.getAttribute("role") ?? section?.tagName.toLowerCase()).toBe("section");
      expect(section.querySelector("h2")).toBeTruthy();
    }
    // Every card of the page is reachable from the bar.
    const cards = document.querySelectorAll("main > section");
    expect([...cards].map((c) => c.id)).toEqual(SECTIONS.map(([id]) => id));
  });

  it("keeps one h1 and a heading per card, in order", async () => {
    render(<App api={createMockApi()} {...QUIET} />);
    await settle();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const h2 = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(h2.slice(0, 3)).toEqual(["Ağ", "Bilet kanıtı doğrula", "Yeni etkinlik"]);
    expect(h2).toHaveLength(SECTIONS.length);
  });
});
