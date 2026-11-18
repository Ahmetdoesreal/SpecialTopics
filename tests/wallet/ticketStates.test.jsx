// @vitest-environment jsdom
// WALLET-05: unused / used / souvenir states and the transfer history from GET /tickets/{id}.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockWalletApi } from "../../apps/wallet/src/api/mockWalletApi.js";
import { ApiError, NetworkError, createWalletApi } from "../../apps/wallet/src/api/walletApi.js";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";
import { TICKET_STATES, historyRows, ticketState } from "../../apps/wallet/src/tickets/ticketState.js";
import { assertValid, validateTicket } from "../panel/contract.js";

const KEY = "02" + "ab".repeat(32);
const OTHER = "03" + "cd".repeat(32);
const NOW = Date.parse("2027-06-01T12:00:00Z");
const MINT = "a".repeat(64);
const ASSIGN = "b".repeat(64);
const MOVE = "c".repeat(64);

afterEach(cleanup);

const event = (id, starts, ends) => ({
  id,
  name: id,
  starts_at: starts,
  ends_at: ends,
  price: 200,
  resale_cap: 200,
  currency: "TRY",
  max_transfers: 3,
});
const UPCOMING = event("upcoming", "2027-07-01T15:00:00Z", "2027-07-01T20:00:00Z");
const PAST = event("past", "2027-05-14T15:00:00Z", "2027-05-14T20:00:00Z");

function ticket(n, ev, extra = {}) {
  return {
    id: `${MINT}:${n}`,
    event_id: ev.id,
    outpoint: `${MOVE}:0`,
    status: "assigned",
    holder_pubkey: KEY,
    transfer_count: 1,
    checked_in_at: null,
    ...extra,
  };
}

const HISTORY = [
  { kind: "mint", txid: MINT, outpoint: `${MINT}:0`, holder_pubkey: null, at: "2027-04-01T09:00:00Z", spent: true },
  { kind: "assignment", txid: ASSIGN, outpoint: `${ASSIGN}:0`, holder_pubkey: OTHER, at: "2027-04-02T09:00:00Z", spent: true },
  { kind: "transfer", txid: MOVE, outpoint: `${MOVE}:0`, holder_pubkey: KEY, at: "2027-04-03T09:00:00Z", price: 150, spent: false },
];

describe("ticketState", () => {
  it.each([
    [{}, UPCOMING, "unused"],
    [{ status: "used" }, UPCOMING, "used"],
    [{ checked_in_at: "2027-07-01T15:10:00Z" }, UPCOMING, "used"],
    [{}, PAST, "souvenir"],
    [{ status: "used" }, PAST, "souvenir"],
    [{ status: "void" }, PAST, "void"],
    [{ status: "void" }, UPCOMING, "void"],
    [{ status: "unassigned" }, UPCOMING, "unassigned"],
  ])("%j at %s -> %s", (extra, ev, state) => {
    expect(ticketState({ ...ticket(0, ev, extra), event: ev }, NOW)).toBe(state);
    expect(TICKET_STATES[state].label).toBeTruthy();
  });

  it("an unknown event never makes a souvenir", () => {
    expect(ticketState({ ...ticket(0, PAST), event: null }, NOW)).toBe("unused");
  });
});

describe("historyRows", () => {
  it("labels each output, marks mine and the current one", () => {
    const rows = historyRows(HISTORY, KEY);
    expect(rows.map((r) => r.label)).toEqual(["Basıldı", "Atandı", "Devredildi"]);
    expect(rows.map((r) => r.mine)).toEqual([false, false, true]);
    expect(rows.map((r) => r.current)).toEqual([false, false, true]);
    expect(rows[2].price).toBe(150);
    expect(historyRows(HISTORY.slice(0, 2), OTHER)[1].label).toBe("Size atandı");
  });

  it("tolerates a missing history", () => {
    expect(historyRows(undefined, KEY)).toEqual([]);
  });
});

describe("getTicket", () => {
  it("GETs /tickets/{id} with the id escaped", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" });
    await createWalletApi({ fetch }).getTicket(`${MINT}:0`);
    expect(fetch.mock.calls[0][0]).toBe(`/api/tickets/${MINT}%3A0`);
  });

  it("mock: fixture history, a derived one, and 404", async () => {
    const plain = ticket(1, UPCOMING, { transfer_count: 0 });
    const api = createMockWalletApi({ tickets: [{ ...ticket(0, UPCOMING), history: HISTORY }, plain], events: [UPCOMING] });
    expect((await api.getTicket(`${MINT}:0`)).history).toEqual(HISTORY);
    const derived = await api.getTicket(plain.id);
    assertValid(validateTicket, derived);
    expect(derived.history.map((h) => h.kind)).toEqual(["mint", "assignment"]);
    expect(derived.history[0].spent).toBe(true);
    const error = await api.getTicket("nope").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
  });
});

describe("ticket list", () => {
  function setup(api) {
    render(<TicketList api={api} publicKey={KEY} now={() => NOW} />);
    return act(async () => {});
  }

  it("shows state badges and a souvenir badge on past tickets", async () => {
    await setup(
      createMockWalletApi({
        tickets: [ticket(0, UPCOMING), ticket(1, PAST, { status: "used" })],
        events: [UPCOMING, PAST],
      }),
    );
    const [upcoming, past] = screen.getAllByRole("listitem").filter((li) => li.classList.contains("wallet__ticket"));
    expect(upcoming.querySelector("[data-state]").dataset.state).toBe("unused");
    expect(within(upcoming).getByText("Kullanılmamış")).toBeTruthy();
    expect(within(past).getByText("Hatıra").dataset.state).toBe("souvenir");
    expect(within(past).getByText("Katıldım")).toBeTruthy();
  });

  it("loads the history on demand", async () => {
    const api = createMockWalletApi({ tickets: [{ ...ticket(0, UPCOMING), history: HISTORY }], events: [UPCOMING] });
    const getTicket = vi.spyOn(api, "getTicket");
    await setup(api);
    expect(getTicket).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Geçmişi göster" })));
    const history = screen.getByRole("region", { name: "Bilet geçmişi" });
    const items = within(history).getAllByRole("listitem");
    expect(items.map((li) => li.dataset.kind)).toEqual(["mint", "assignment", "transfer"]);
    expect(within(items[0]).getByText(/Kulüpte/)).toBeTruthy();
    expect(within(items[1]).getByText(/Sahibi: 03cdcdcd…cdcd/)).toBeTruthy();
    expect(within(items[2]).getByText(/Sahibi: siz · güncel/)).toBeTruthy();
    expect(within(items[2]).getByText(/150 ₺/)).toBeTruthy();
    expect(within(items[2]).getByText(`${MOVE.slice(0, 8)}…`).getAttribute("title")).toBe(MOVE);
  });

  it("explains a failed history load and retries", async () => {
    const api = createMockWalletApi({ tickets: [ticket(0, UPCOMING)], events: [UPCOMING] });
    const real = api.getTicket;
    api.getTicket = vi.fn().mockRejectedValueOnce(new NetworkError(new Error("down"))).mockImplementation(real);
    await setup(api);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Geçmişi göster" })));
    expect(screen.getByText("Sunucuya ulaşılamadı.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(within(screen.getByRole("region", { name: "Bilet geçmişi" })).getAllByRole("listitem")).toHaveLength(2);
  });
});
