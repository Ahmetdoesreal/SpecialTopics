// @vitest-environment jsdom
// WALLET-13: past event tickets and the "Katıldım" badge, on contract-shaped mock data.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoWalletApi, demoWalletData } from "../../apps/wallet/src/data/demoTickets.js";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";
import {
  ATTENDANCE,
  attendance,
  isPastTicket,
  splitTickets,
} from "../../apps/wallet/src/tickets/pastTickets.js";
import { assertValid, validateEvent, validateTicket } from "../panel/contract.js";

const KEY = "02" + "ab".repeat(32);
const NOW = Date.parse("2027-06-01T12:00:00Z");

afterEach(cleanup);

function ticket(id, event, extra = {}) {
  return {
    id: `${"c".repeat(63)}${id}:0`,
    event_id: event.id,
    outpoint: `${"f".repeat(64)}:0`,
    status: "assigned",
    holder_pubkey: KEY,
    transfer_count: 0,
    checked_in_at: null,
    event,
    ...extra,
  };
}

const event = (id, starts, ends) => ({ id, name: id, starts_at: starts, ends_at: ends });
const PAST = event("past", "2027-05-14T15:00:00Z", "2027-05-14T20:00:00Z");
const OLDER = event("older", "2027-03-01T17:00:00Z", "2027-03-01T20:00:00Z");
const RUNNING = event("running", "2027-06-01T10:00:00Z", "2027-06-01T14:00:00Z");

describe("past tickets", () => {
  it("a ticket is past once its event has ended", () => {
    expect(isPastTicket(ticket(1, PAST), NOW)).toBe(true);
    expect(isPastTicket(ticket(2, RUNNING), NOW)).toBe(false); // still on: show it at the gate
    expect(isPastTicket(ticket(3, PAST), Date.parse(PAST.ends_at))).toBe(true); // at the end
    expect(isPastTicket({ ...ticket(4, PAST), event: null }, NOW)).toBe(false); // unknown: keep it usable
  });

  it.each([
    [{ status: "used" }, "attended"],
    [{ status: "assigned", checked_in_at: "2027-05-14T14:40:00Z" }, "attended"], // flag alone counts
    [{ status: "assigned" }, "missed"],
    [{ status: "void" }, "void"],
  ])("%j -> %s", (extra, kind) => {
    expect(attendance(ticket(1, PAST, extra))).toBe(kind);
    expect(ATTENDANCE[kind].label).toBeTruthy();
  });

  it("splits current and past, newest past event first", () => {
    const tickets = [ticket(1, OLDER), ticket(2, RUNNING), ticket(3, PAST), ticket(4, PAST)];
    const { current, past } = splitTickets(tickets, NOW);
    expect(current.map((t) => t.event_id)).toEqual(["running"]);
    expect(past.map((t) => t.event_id)).toEqual(["past", "past", "older"]);
  });
});

describe("demo data", () => {
  it("is contract-shaped and dated around now", () => {
    const { events, tickets } = demoWalletData(KEY, NOW);
    for (const e of events) assertValid(validateEvent, e);
    for (const t of tickets) assertValid(validateTicket, t);
    const joined = tickets.map((t) => ({ ...t, event: events.find((e) => e.id === t.event_id) }));
    const { current, past } = splitTickets(joined, NOW);
    expect(current).toHaveLength(1);
    expect(past.map(attendance)).toEqual(["missed", "attended"]);
    for (const e of events) {
      expect(e.status).toBe(Date.parse(e.ends_at) <= NOW ? "finished" : "minted");
    }
    // The attended ticket was checked in around its event, before it ended.
    const used = joined.find((t) => t.status === "used");
    expect(Date.parse(used.checked_in_at)).toBeLessThan(Date.parse(used.event.ends_at));
  });

  it("answers for whichever key the wallet holds", async () => {
    const api = createDemoWalletApi({ now: () => NOW });
    const tickets = await api.listTickets(KEY);
    expect(tickets).toHaveLength(3);
    expect(new Set(tickets.map((t) => t.holder_pubkey))).toEqual(new Set([KEY]));
    expect((await api.getEvent(tickets[0].event_id)).id).toBe(tickets[0].event_id);
  });
});

describe("ticket list with past events", () => {
  async function renderList(now = () => NOW) {
    const api = createDemoWalletApi({ now: () => NOW });
    render(<TicketList api={api} publicKey={KEY} onCheckIn={vi.fn()} onTransfer={vi.fn()} now={now} />);
    return screen.findByRole("region", { name: "Geçmiş etkinlikler" });
  }

  it("shows past tickets with badges and no actions", async () => {
    const past = await renderList();
    const cards = within(past).getAllByRole("listitem");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Caz Gecesi", "Kış Konseri"]);
    const badges = cards.map((c) => c.querySelector("[data-attendance]"));
    expect(badges.map((b) => b.dataset.attendance)).toEqual(["missed", "attended"]);
    expect(badges[1].textContent).toBe("✓ Katıldım");
    expect(badges[1].querySelector("[aria-hidden]").textContent.trim()).toBe("✓"); // the word is read, not the mark
    expect(within(cards[1]).getByText("Giriş")).toBeTruthy();
    expect(within(cards[0]).queryByText("Giriş")).toBeNull();
    for (const card of cards) expect(within(card).queryByRole("button")).toBeNull();
    // The section's only buttons share the collection (WALLET-15).
    expect(within(past).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Koleksiyonu paylaş",
      "Dosya olarak indir",
    ]);
    expect(within(past).getByText("1 etkinliğe katıldınız.")).toBeTruthy();
  });

  it("keeps the upcoming ticket in the main list with its actions", async () => {
    await renderList();
    const main = screen.getByRole("region", { name: "Biletlerim" });
    const upcoming = within(main).getAllByRole("listitem")[0];
    expect(within(upcoming).getByRole("heading").textContent).toBe("Bahar Şenliği");
    expect(within(upcoming).getByRole("button", { name: "Kapıda göster" })).toBeTruthy();
    expect(within(upcoming).getByRole("button", { name: "Devret" })).toBeTruthy();
  });

  it("says when only past tickets are left", async () => {
    const later = () => NOW + 90 * 86_400_000; // every demo event is over
    await renderList(later);
    expect(screen.getByText("Yaklaşan bir etkinlik biletiniz yok.")).toBeTruthy();
    const past = screen.getByRole("region", { name: "Geçmiş etkinlikler" });
    expect(within(past).getAllByRole("listitem")).toHaveLength(3);
  });
});
