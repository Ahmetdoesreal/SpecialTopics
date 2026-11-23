// @vitest-environment jsdom
// PANEL-14: a lost ticket is voided, a replacement minted and assigned to the holder's new key.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpApi } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { loadLog } from "../../apps/organizer-panel/src/assign/assignLog.js";
import { EventDetail } from "../../apps/organizer-panel/src/events/EventDetail.jsx";
import { LostTicket } from "../../apps/organizer-panel/src/reissue/LostTicket.jsx";
import {
  findTickets,
  reissueBlock,
  reissueError,
  ticketLabel,
} from "../../apps/organizer-panel/src/reissue/lostTicket.js";
import { assertValid, openapi, validateTicket } from "./contract.js";

const LOST = "02" + "11".repeat(32);
const NEW = "03" + "22".repeat(32);
const OTHER = "02" + "33".repeat(32);
const MINT = "ab".repeat(32);

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(openapi, "openapi");
const validReissue = ajv.getSchema("openapi#/components/schemas/TicketReissue");

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
}

async function mintedApi(capacity = 4) {
  const api = createMockApi({ mintStepMs: 0 });
  const event = await api.createEvent({
    name: "Bahar",
    starts_at: "2030-05-14T15:00:00Z",
    ends_at: "2030-05-14T20:00:00Z",
    capacity,
    price: 10000,
    currency: "TRY",
    resale_cap: 10000,
  });
  await api.mintEvent(event.id, { idempotencyKey: "k" });
  for (let i = 0; i < 20 && (await api.getEvent(event.id)).status !== "minted"; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    await api.mintEvent(event.id, { idempotencyKey: "k" });
  }
  const tickets = await api.listTickets({ event_id: event.id });
  return { api, event: await api.getEvent(event.id), tickets };
}

async function show(api, event, storage = memoryStorage()) {
  render(<LostTicket api={api} events={[event]} explorer="" storage={storage} />);
  await act(async () => {});
  return storage;
}

function search(text) {
  fireEvent.change(screen.getByLabelText("Bilet numarası ya da eski anahtar"), { target: { value: text } });
}

afterEach(cleanup);

describe("helpers", () => {
  const t = (n, extra = {}) => ({ id: `${MINT}:${n - 1}`, status: "assigned", holder_pubkey: LOST, ...extra });

  it("finds by number or by old key", () => {
    const tickets = [t(1), t(2, { holder_pubkey: OTHER }), t(12), { id: `${"cd".repeat(32)}:0`, replaces: `${MINT}:0` }];
    expect(findTickets(tickets, "#12").map((x) => x.id)).toEqual([`${MINT}:11`]);
    expect(findTickets(tickets, " 2 ").map((x) => x.id)).toEqual([`${MINT}:1`]);
    expect(findTickets(tickets, "1")).toHaveLength(1); // the replacement's vout 0 is not "#1"
    expect(findTickets(tickets, LOST.toUpperCase()).map((x) => x.id)).toEqual([`${MINT}:0`, `${MINT}:11`]);
    expect(findTickets(tickets, "Ali Veli")).toEqual([]);
    expect(findTickets(tickets, "")).toEqual([]);
  });

  it("only an assigned, unused ticket can be reissued", () => {
    expect(reissueBlock(t(1))).toBeNull();
    expect(reissueBlock(t(1, { status: "used" }))).toMatch(/kullanılmış/);
    expect(reissueBlock(t(1, { checked_in_at: "2030-05-14T15:10:00Z" }))).toMatch(/kullanılmış/);
    expect(reissueBlock(t(1, { status: "void", replaced_by: "x" }))).toMatch(/yedek bilet basılmış/);
    expect(reissueBlock(t(1, { status: "unassigned", holder_pubkey: null }))).toMatch(/doğrudan atayın/);
    expect(reissueBlock(undefined)).toMatch(/bilet yok/);
  });

  it("labels replacements by the ticket they replace", () => {
    const original = t(7);
    const replacement = { id: `${"cd".repeat(32)}:0`, replaces: original.id };
    expect(ticketLabel(original, [original])).toBe("#7");
    expect(ticketLabel(replacement, [original, replacement])).toBe("#7 yedeği");
    expect(ticketLabel(replacement, [replacement])).toBe("Yedek bilet");
  });

  it.each([
    [409, "output_spent", /zincirde başka bir işlemle/],
    [409, "ticket_used", /kullanılmış/],
    [404, "not_found", /bulunamadı/],
    [502, "chain_error", /eski bilet geçerli kaldı/],
    [401, "unauthorized", /anahtar/i],
  ])("explains %i %s", (status, code, text) => {
    expect(reissueError(new ApiError({ status, code, title: "x" })).message).toMatch(text);
  });

  it("explains a network failure", () => {
    expect(reissueError(new TypeError("offline")).message).toMatch(/Sunucuya ulaşılamadı/);
  });
});

describe("mock API reissue", () => {
  it("voids the old ticket and mints an unassigned replacement, contract-shaped", async () => {
    const { api, tickets } = await mintedApi();
    await api.assignTicket(tickets[0].id, LOST);
    const result = await api.reissueTicket(tickets[0].id);
    expect(validReissue(result), JSON.stringify(validReissue.errors)).toBe(true);
    expect(result.voided).toMatchObject({ status: "void", replaced_by: result.replacement.id });
    expect(result.replacement).toMatchObject({ status: "unassigned", replaces: tickets[0].id, holder_pubkey: null });
    assertValid(validateTicket, result.replacement);
    await expect(api.reissueTicket(tickets[0].id)).rejects.toMatchObject({ problem: { code: "ticket_void" } });
    await expect(api.reissueTicket(tickets[1].id)).rejects.toMatchObject({ problem: { code: "ticket_not_assigned" } });
  });
});

describe("LostTicket", () => {
  it("voids, reissues and assigns the replacement to the new key", async () => {
    const { api, event, tickets } = await mintedApi();
    await api.assignTicket(tickets[2].id, LOST);
    const reissue = vi.spyOn(api, "reissueTicket");
    const storage = await show(api, event);

    search("#3");
    const matches = within(screen.getByRole("list", { name: "Bulunan biletler" })).getAllByRole("button");
    expect(matches).toHaveLength(1);
    fireEvent.click(matches[0]);
    const confirm = screen.getByRole("group", { name: "Geçersiz kılmayı onayla" });
    expect(within(confirm).getByText(/Bu geri alınamaz/)).toBeTruthy();
    const go = within(confirm).getByRole("button", { name: "Eski bileti geçersiz kıl ve yedek bas" });
    expect(go.disabled).toBe(true); // identity not confirmed yet
    fireEvent.click(within(confirm).getByRole("checkbox"));
    await act(async () => fireEvent.click(go));
    expect(reissue).toHaveBeenCalledWith(tickets[2].id);
    expect(screen.getByText("Eski bilet geçersiz kılındı.")).toBeTruthy();

    const key = screen.getByLabelText("Yeni cüzdan anahtarı");
    fireEvent.change(key, { target: { value: LOST } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yedek bileti ata" })));
    expect(screen.getByText(/kaybolan anahtar/)).toBeTruthy();
    fireEvent.change(key, { target: { value: `  ${NEW.toUpperCase()} ` } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yedek bileti ata" })));
    expect(screen.getByText("Yedek bilet atandı.")).toBeTruthy();

    const all = await api.listTickets({ event_id: event.id });
    const old = all.find((t) => t.id === tickets[2].id);
    const replacement = all.find((t) => t.id === old.replaced_by);
    expect(old.status).toBe("void");
    expect(replacement).toMatchObject({ status: "assigned", holder_pubkey: NEW, replaces: old.id });
    const [entry] = loadLog(storage);
    expect(entry).toMatchObject({ ticket_id: replacement.id, holder_pubkey: NEW, mode: "reissue" });
  });

  it("refuses used, unassigned and void tickets without calling the API", async () => {
    const { api, event, tickets } = await mintedApi();
    await api.assignTicket(tickets[0].id, LOST);
    await api.reissueTicket(tickets[0].id);
    const reissue = vi.spyOn(api, "reissueTicket");
    await show(api, event);
    search("1");
    fireEvent.click(within(screen.getByRole("list", { name: "Bulunan biletler" })).getByRole("button"));
    expect(screen.getByText(/yedek bilet basılmış/)).toBeTruthy();
    search("2");
    fireEvent.click(within(screen.getByRole("list", { name: "Bulunan biletler" })).getByRole("button"));
    expect(screen.getByText(/doğrudan atayın/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Geçersiz kılmayı onayla" })).toBeNull();
    expect(reissue).not.toHaveBeenCalled();
  });

  it("finds a ticket by the old key and can leave the replacement for later", async () => {
    const { api, event, tickets } = await mintedApi();
    await api.assignTicket(tickets[1].id, LOST);
    await show(api, event);
    search(LOST);
    fireEvent.click(within(screen.getByRole("list", { name: "Bulunan biletler" })).getByRole("button"));
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Eski bileti geçersiz kıl ve yedek bas" })),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sonra ata" }));
    expect(screen.getByText("Yedek bilet atanmadı.")).toBeTruthy();
    const unassigned = await api.listTickets({ event_id: event.id, status: "unassigned" });
    expect(unassigned.some((t) => t.replaces === tickets[1].id)).toBe(true);
  });

  it("keeps the old ticket when the chain fails", async () => {
    const { api, event, tickets } = await mintedApi();
    await api.assignTicket(tickets[0].id, LOST);
    api.reissueTicket = vi.fn().mockRejectedValue(new ApiError({ status: 502, code: "chain_error", title: "x" }));
    await show(api, event);
    search("#1");
    fireEvent.click(within(screen.getByRole("list", { name: "Bulunan biletler" })).getByRole("button"));
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Eski bileti geçersiz kıl ve yedek bas" })),
    );
    expect(screen.getByText("Bilet yeniden düzenlenemedi.")).toBeTruthy();
    expect(screen.getByText(/eski bilet geçerli kaldı/)).toBeTruthy();
    expect(screen.queryByLabelText("Yeni cüzdan anahtarı")).toBeNull();
  });

  it("says when nothing matches", async () => {
    const { api, event } = await mintedApi();
    await show(api, event);
    search("#99");
    expect(screen.getByText("Bu numarada ya da anahtarda bir bilet yok.")).toBeTruthy();
  });
});

describe("event detail after a reissue", () => {
  it("shows the void ticket pointing at its replacement", async () => {
    const { api, event, tickets } = await mintedApi(2);
    await api.assignTicket(tickets[1].id, LOST);
    await api.reissueTicket(tickets[1].id);
    render(<EventDetail api={api} events={[event]} pollMs={0} explorer="" />);
    await act(async () => {});
    const table = screen.getByRole("table");
    const voidRow = within(table)
      .getAllByRole("row")
      .find((r) => r.dataset.status === "void");
    expect(voidRow.textContent).toContain("#2");
    expect(voidRow.textContent).toContain("→ #2 yedeği");
    expect(within(table).getAllByText("#2 yedeği").length).toBeGreaterThan(0);
  });
});

describe("HTTP client", () => {
  it("posts the reissue with the organizer token", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    await createHttpApi({ fetch, getToken: () => "secret" }).reissueTicket("a:1");
    expect(fetch.mock.calls[0][0]).toBe("/api/tickets/a%3A1/reissue");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", headers: { Authorization: "Bearer secret" } });
  });
});
