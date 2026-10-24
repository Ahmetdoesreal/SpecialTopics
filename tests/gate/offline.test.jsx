// @vitest-environment jsdom
// GATE-07: download the event's valid ticket list into IndexedDB before doors open.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError, createGateApi } from "../../apps/gate-scanner/src/api/gateApi.js";
import { OfflineList } from "../../apps/gate-scanner/src/offline/OfflineList.jsx";
import {
  TicketListError,
  checkTicketList,
  downloadTicketList,
} from "../../apps/gate-scanner/src/offline/ticketList.js";
import { TicketStoreError, openTicketStore } from "../../apps/gate-scanner/src/offline/ticketStore.js";

afterEach(cleanup);

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(resolve(here, "../../contracts/schemas/gate-ticket-list.schema.json"), "utf8"),
);
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validateSchema = ajv.compile(schema);

const EVENT = "spring-fest-2027";
const SCRIPT = "63" + "21" + "02" + "11".repeat(32) + "ad" + "21" + "03" + "22".repeat(32) + "ac67" + "68";

function ticket(n, extra = {}) {
  const hex = n.toString(16).padStart(2, "0");
  return {
    ticket_id: `${"aa".repeat(32)}:${n}`,
    outpoint: `${hex.repeat(32)}:0`,
    holder_pubkey: `02${hex.repeat(32)}`,
    witness_script_hex: SCRIPT,
    ...extra,
  };
}

function list(count = 3, extra = {}) {
  return {
    event_id: EVENT,
    generated_at: "2027-05-14T14:00:00Z",
    block_height: 120_345,
    tickets: Array.from({ length: count }, (_, i) => ticket(i + 1)),
    ...extra,
  };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

describe("checkTicketList", () => {
  it("accepts what the contract schema accepts", () => {
    for (const valid of [list(), list(0), { ...list(1), block_height: undefined }]) {
      const clean = JSON.parse(JSON.stringify(valid));
      expect(validateSchema(clean)).toBe(true);
      expect(checkTicketList(clean, EVENT)).toEqual([]);
    }
  });

  it.each([
    ["root", [], ""],
    ["unknown top-level field", { ...list(), extra: 1 }, "/extra"],
    ["missing tickets", { ...list(), tickets: undefined }, "/tickets"],
    ["bad event id", { ...list(), event_id: "a b" }, "/event_id"],
    ["bad generated_at", { ...list(), generated_at: "yesterday" }, "/generated_at"],
    ["negative block height", { ...list(), block_height: -1 }, "/block_height"],
    ["unknown ticket field", list(1, { tickets: [{ ...ticket(1), price: 1 }] }), "/tickets/0/price"],
    ["upper-case outpoint", list(1, { tickets: [ticket(1, { outpoint: `${"AB".repeat(32)}:0` })] }), "/tickets/0/outpoint"],
    ["bad pubkey", list(1, { tickets: [ticket(1, { holder_pubkey: `04${"11".repeat(32)}` })] }), "/tickets/0/holder_pubkey"],
    ["odd hex", list(1, { tickets: [ticket(1, { witness_script_hex: "abc" })] }), "/tickets/0/witness_script_hex"],
    ["missing ticket_id", list(1, { tickets: [{ ...ticket(1), ticket_id: undefined }] }), "/tickets/0/ticket_id"],
  ])("rejects %s like the schema", (_name, value, path) => {
    const clean = JSON.parse(JSON.stringify(value));
    expect(validateSchema(clean)).toBe(false);
    expect(checkTicketList(clean, EVENT).map((p) => p.path)).toContain(path);
  });

  it("also refuses a list for another event and duplicate tickets or outputs", () => {
    expect(checkTicketList(list(1, { event_id: "other" }), EVENT)[0]).toEqual({
      path: "/event_id",
      message: "list is for other",
    });
    const doubled = list(0, { tickets: [ticket(1), ticket(1, { outpoint: `${"ff".repeat(32)}:0` })] });
    expect(checkTicketList(doubled, EVENT).map((p) => p.message)).toEqual(["duplicate ticket"]);
    const shared = list(0, { tickets: [ticket(1), ticket(2, { outpoint: ticket(1).outpoint })] });
    expect(checkTicketList(shared, EVENT).map((p) => p.message)).toEqual(["duplicate outpoint"]);
    expect(checkTicketList(list(1, { tickets: [ticket(1, { outpoint: `${"aa".repeat(32)}:4294967296` })] }))).toHaveLength(1);
  });
});

describe("downloadTicketList", () => {
  it("calls the contract path and returns a checked list", async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(200, list()));
    const api = createGateApi({ fetch });
    expect(await downloadTicketList(api, EVENT)).toEqual(list());
    expect(fetch.mock.calls[0][0]).toBe(`/api/events/${EVENT}/gate-tickets`);
    expect(fetch.mock.calls[0][1].method).toBeUndefined();
  });

  it("throws TicketListError with every problem for a bad list", async () => {
    const api = { getTicketList: async () => list(1, { tickets: [ticket(1, { holder_pubkey: "x", outpoint: "y" })] }) };
    const error = await downloadTicketList(api, EVENT).catch((e) => e);
    expect(error).toBeInstanceOf(TicketListError);
    expect(error.problems.map((p) => p.path)).toEqual(["/tickets/0/outpoint", "/tickets/0/holder_pubkey"]);
  });
});

describe("ticket store", () => {
  const open = (indexedDB = new IDBFactory()) => openTicketStore({ indexedDB, IDBKeyRange });

  it("stores a list and finds tickets by id and by current outpoint", async () => {
    const store = await open();
    const meta = await store.replaceList(list(), new Date("2027-05-14T15:00:00Z"));
    expect(meta).toEqual({
      event_id: EVENT,
      generated_at: "2027-05-14T14:00:00Z",
      block_height: 120_345,
      downloaded_at: "2027-05-14T15:00:00.000Z",
      count: 3,
    });
    expect(await store.getList(EVENT)).toEqual(meta);
    expect(await store.count(EVENT)).toBe(3);
    expect(await store.getTicket(EVENT, ticket(2).ticket_id)).toEqual(ticket(2));
    expect(await store.findByOutpoint(EVENT, ticket(3).outpoint)).toEqual(ticket(3));
    expect(await store.findByOutpoint(EVENT, `${"99".repeat(32)}:0`)).toBeNull();
    expect(await store.getList("other")).toBeNull();
    store.close();
  });

  it("replaces an event's list as a whole and leaves other events alone", async () => {
    const store = await open();
    await store.replaceList(list(3));
    await store.replaceList({ ...list(2), event_id: "winter" });
    // Ticket 1 moved to a new output, ticket 3 is gone (void or used elsewhere).
    const moved = ticket(1, { outpoint: `${"77".repeat(32)}:0`, holder_pubkey: `03${"77".repeat(32)}` });
    await store.replaceList({ ...list(0), tickets: [moved, ticket(2)], block_height: undefined });
    expect(await store.count(EVENT)).toBe(2);
    expect(await store.findByOutpoint(EVENT, ticket(1).outpoint)).toBeNull();
    expect(await store.findByOutpoint(EVENT, moved.outpoint)).toEqual(moved);
    expect(await store.getTicket(EVENT, ticket(3).ticket_id)).toBeNull();
    expect((await store.getList(EVENT)).block_height).toBeNull();
    expect(await store.count("winter")).toBe(2);
    await store.removeList("winter");
    expect(await store.getList("winter")).toBeNull();
    expect(await store.count("winter")).toBe(0);
    expect(await store.count(EVENT)).toBe(2);
    store.close();
  });

  it("keeps the old list when a replacement fails half way", async () => {
    const store = await open();
    await store.replaceList(list(3));
    // Two tickets in the same output violate the unique outpoint index: the
    // transaction aborts and nothing of the new list is kept.
    const broken = list(0, { tickets: [ticket(4), ticket(5, { outpoint: ticket(4).outpoint })] });
    await expect(store.replaceList(broken)).rejects.toBeInstanceOf(TicketStoreError);
    expect(await store.count(EVENT)).toBe(3);
    expect(await store.getTicket(EVENT, ticket(4).ticket_id)).toBeNull();
    expect((await store.getList(EVENT)).count).toBe(3);
    store.close();
  });

  it("persists across reopening and explains a missing IndexedDB", async () => {
    const indexedDB = new IDBFactory();
    const first = await open(indexedDB);
    await first.replaceList(list(2));
    first.close();
    const second = await open(indexedDB);
    expect(await second.count(EVENT)).toBe(2);
    second.close();
    await expect(openTicketStore({ indexedDB: null, IDBKeyRange })).rejects.toBeInstanceOf(TicketStoreError);
  });
});

describe("OfflineList", () => {
  function setup({ api, indexedDB = new IDBFactory() } = {}) {
    const storeOptions = {
      openStore: () => openTicketStore({ indexedDB, IDBKeyRange }),
      now: () => new Date("2027-05-14T15:00:00Z"),
    };
    return { api, storeOptions, indexedDB };
  }

  async function renderCard(props) {
    render(<OfflineList eventId={EVENT} {...props} />);
    // fake-indexeddb answers on later ticks: wait until the stored list is read.
    await waitFor(() => expect(screen.queryByText("Liste okunuyor…")).toBeNull());
  }

  async function click(name) {
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "İndiriliyor…" })).toBeNull());
  }

  it("downloads the list, stores it and shows its summary", async () => {
    const api = { getTicketList: vi.fn().mockResolvedValue(list(3)) };
    const { storeOptions, indexedDB } = setup({ api });
    await renderCard({ api, storeOptions });
    expect(screen.getByText(/Bu cihazda liste yok/)).toBeTruthy();
    await click("Bilet listesini indir");
    expect(api.getTicketList).toHaveBeenCalledWith(EVENT);
    expect(await screen.findByText("3")).toBeTruthy();
    expect(screen.getByText("120345")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Listeyi yenile" })).toBeTruthy();
    const store = await openTicketStore({ indexedDB, IDBKeyRange });
    expect(await store.count(EVENT)).toBe(3);
    store.close();
  });

  it("shows a list downloaded earlier without going online", async () => {
    const indexedDB = new IDBFactory();
    const store = await openTicketStore({ indexedDB, IDBKeyRange });
    await store.replaceList(list(5));
    store.close();
    const api = { getTicketList: vi.fn() };
    await renderCard({ api, storeOptions: setup({ api, indexedDB }).storeOptions });
    expect(screen.getByText("5")).toBeTruthy();
    expect(api.getTicketList).not.toHaveBeenCalled();
  });

  it.each([
    [new NetworkError(new Error("offline")), /Sunucuya ulaşılamadı/],
    [new ApiError(404, null), /Bu etkinlik için liste yok/],
  ])("explains a failed download (%s) and keeps the stored list", async (error, text) => {
    const indexedDB = new IDBFactory();
    const store = await openTicketStore({ indexedDB, IDBKeyRange });
    await store.replaceList(list(2));
    store.close();
    const api = { getTicketList: vi.fn().mockRejectedValue(error) };
    await renderCard({ api, storeOptions: setup({ api, indexedDB }).storeOptions });
    await click("Listeyi yenile");
    expect(screen.getByRole("alert").textContent).toMatch(text);
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("refuses a malformed list and keeps the stored one", async () => {
    const indexedDB = new IDBFactory();
    const store = await openTicketStore({ indexedDB, IDBKeyRange });
    await store.replaceList(list(2));
    store.close();
    const api = { getTicketList: vi.fn().mockResolvedValue({ ...list(9), event_id: "other" }) };
    await renderCard({ api, storeOptions: setup({ api, indexedDB }).storeOptions });
    await click("Listeyi yenile");
    expect(screen.getByRole("alert").textContent).toMatch(/liste hatalı/);
    const again = await openTicketStore({ indexedDB, IDBKeyRange });
    expect(await again.count(EVENT)).toBe(2);
    again.close();
  });

  it("disables downloading when the device cannot store the list", async () => {
    const api = { getTicketList: vi.fn() };
    await renderCard({ api, storeOptions: { openStore: () => openTicketStore({ indexedDB: null, IDBKeyRange }) } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/kaydedilemedi/);
    expect(screen.getByRole("button", { name: "Bilet listesini indir" }).disabled).toBe(true);
  });
});
