// @vitest-environment jsdom
// PANEL-11: CSV bulk assignment and the assignment history.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { AssignPanel } from "../../apps/organizer-panel/src/assign/AssignPanel.jsx";
import { appendLog, loadLog, logCsv } from "../../apps/organizer-panel/src/assign/assignLog.js";
import { MAX_ROWS, ROW_ERRORS, parseCsv, planAssignments } from "../../apps/organizer-panel/src/assign/bulkCsv.js";

const K1 = "02" + "11".repeat(32);
const K2 = "03" + "22".repeat(32);
const K3 = "02" + "33".repeat(32);
const MINT = "ab".repeat(32);
const free = (...numbers) => numbers.map((n) => ({ id: `${MINT}:${n - 1}`, status: "unassigned" }));

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
}

afterEach(cleanup);

describe("parseCsv", () => {
  it("reads keys and optional ticket numbers, with or without a header", () => {
    const rows = parseCsv(`\uFEFFholder_pubkey,ticket\n${K1.toUpperCase()},3\n\n# comment\n"${K2}"\n${K3};#7`);
    expect(rows).toEqual([
      { line: 2, key: K1, error: null, ticketNo: 3 },
      { line: 5, key: K2, error: null, ticketNo: null },
      { line: 6, key: K3, error: null, ticketNo: 7 },
    ]);
  });

  it("flags bad rows with a reason", () => {
    const rows = parseCsv(`nonsense\n04${"ab".repeat(64)}\n${K1},zero\n${K1},0\n${K1},2,Ali Veli`);
    expect(rows.map((r) => r.error)).toEqual(["bad_key", "uncompressed_key", "bad_ticket", "bad_ticket", "extra_columns"]);
    for (const row of rows) expect(ROW_ERRORS[row.error]).toBeTruthy();
  });
});

describe("planAssignments", () => {
  it("takes asked-for tickets first, then fills the rest in number order", () => {
    const plan = planAssignments(parseCsv(`${K1}\n${K2},1\n${K3}`), free(1, 2, 3));
    expect(plan.rows.map((r) => r.ticket?.id)).toEqual([`${MINT}:1`, `${MINT}:0`, `${MINT}:2`]);
    expect(plan.ready).toBe(3);
  });

  it("refuses taken, doubled and missing tickets", () => {
    const plan = planAssignments(parseCsv(`${K1},9\n${K2},2\n${K3},2\n${K1}\n${K2}`), free(1, 2));
    expect(plan.rows.map((r) => r.error)).toEqual(["ticket_taken", "ticket_twice", "ticket_twice", null, null]);
    const short = planAssignments(parseCsv(`${K1}\n${K2}\n${K3}`), free(5));
    expect(short.rows.map((r) => r.error)).toEqual([null, "no_ticket_left", "no_ticket_left"]);
  });

  it("caps a run", () => {
    const text = Array.from({ length: MAX_ROWS + 1 }, () => K1).join("\n");
    expect(planAssignments(parseCsv(text), free(1)).tooMany).toBe(true);
  });
});

describe("assignLog", () => {
  it("keeps newest first and exports CSV the import can read back", () => {
    const storage = memoryStorage();
    appendLog([{ event_id: "e", ticket_id: `${MINT}:0`, holder_pubkey: K1, txid: "t1", mode: "single", at: "2027-01-01T10:00:00.000Z" }], storage);
    appendLog([{ event_id: "e", ticket_id: `${MINT}:4`, holder_pubkey: K2, txid: "t2", mode: "bulk", at: "2027-01-01T10:05:00.000Z" }], storage);
    const log = loadLog(storage);
    expect(log.map((e) => e.ticket_id)).toEqual([`${MINT}:4`, `${MINT}:0`]);
    const csv = logCsv(log);
    expect(csv.split("\n")[1]).toBe(`${K2},5,${MINT}:4,t2,bulk,2027-01-01T10:05:00.000Z`);
    expect(parseCsv(csv).map((r) => [r.key, r.ticketNo])).toEqual([
      [K2, 5],
      [K1, 1],
    ]);
  });

  it("survives broken storage", () => {
    const broken = { getItem: () => "{oops", setItem: () => { throw new Error("full"); }, removeItem() {} };
    expect(loadLog(broken)).toEqual([]);
    expect(() => appendLog([{ ticket_id: "x:0" }], broken)).not.toThrow();
  });
});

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
  return { api, event: await api.getEvent(event.id) };
}

async function renderPanel(api, event, storage = memoryStorage()) {
  render(<AssignPanel api={api} events={[event]} storage={storage} explorer="" />);
  await act(async () => {});
  return storage;
}

describe("BulkAssign in the panel", () => {
  it("assigns every planned row, logs them, and lists them in the history", async () => {
    const { api, event } = await mintedApi(4);
    const storage = await renderPanel(api, event);
    fireEvent.change(screen.getByLabelText("CSV (holder_pubkey,ticket)"), { target: { value: `${K1},2\n${K2}\nbad` } });
    const plan = screen.getByRole("table", { name: "Toplu atama planı" });
    expect(within(plan).getAllByRole("row")).toHaveLength(4);
    expect(screen.getByText(/2 satır atanabilir, 1 satırda sorun var/)).toBeTruthy();
    // PANEL-12: without the payment confirmation the click explains what is missing.
    const spy = vi.spyOn(api, "assignTicket");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "2 bileti ata" })));
    expect(spy).not.toHaveBeenCalled();
    const paid = screen.getByLabelText(/Listedeki her alıcının ödemesini/);
    expect(paid.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/listedeki ödemelerin hepsini aldığınızı onaylayın/)).toBeTruthy();
    spy.mockRestore();
    fireEvent.click(paid);
    expect(paid.getAttribute("aria-invalid")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "2 bileti ata" })));

    const tickets = await api.listTickets({ event_id: event.id });
    expect(tickets.find((t) => t.id.endsWith(":1")).holder_pubkey).toBe(K1);
    expect(tickets.find((t) => t.id.endsWith(":0")).holder_pubkey).toBe(K2);
    expect(loadLog(storage).map((e) => e.mode)).toEqual(["bulk", "bulk"]);
    const history = screen.getByRole("table", { name: "Atama geçmişi" });
    expect(within(history).getAllByRole("row")).toHaveLength(3);
    expect(within(history).getAllByText("CSV")).toHaveLength(2);
  });

  it("reports a failed row and keeps going; stops on an access error", async () => {
    const { api, event } = await mintedApi(4);
    const real = api.assignTicket.bind(api);
    let calls = 0;
    api.assignTicket = vi.fn(async (id, key) => {
      calls += 1;
      if (calls === 1) throw new ApiError({ status: 502, code: "chain_error", title: "x" });
      if (calls === 3) throw new ApiError({ status: 401, code: "unauthorized", title: "x" });
      return real(id, key);
    });
    await renderPanel(api, event);
    fireEvent.change(screen.getByLabelText("CSV (holder_pubkey,ticket)"), { target: { value: `${K1}\n${K2}\n${K3}\n${K1}` } });
    fireEvent.click(screen.getByLabelText(/Listedeki her alıcının ödemesini/));
    fireEvent.click(screen.getByLabelText("Uyarılı 2 satırı da atamak istiyorum.")); // K1 twice (PANEL-12)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "4 bileti ata" })));
    expect(api.assignTicket).toHaveBeenCalledTimes(3); // the 4th row is never sent
    const states = within(screen.getByRole("table", { name: "Toplu atama planı" }))
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.dataset.state);
    expect(states.slice(0, 3)).toEqual(["failed", "done", "failed"]);
    expect(screen.getByText("Toplu atama durdu.")).toBeTruthy();
  });

  it("logs single assignments too and can clear the history", async () => {
    const { api, event } = await mintedApi(2);
    const storage = await renderPanel(api, event);
    fireEvent.change(screen.getByLabelText("Alıcının cüzdan anahtarı"), { target: { value: K3 } });
    fireEvent.click(screen.getByLabelText(/Ödemeyi sistem dışında/));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Bilet #1 ata/ })));
    expect(loadLog(storage)).toMatchObject([{ mode: "single", holder_pubkey: K3, ticket_id: `${event.mint_txid}:0` }]);
    expect(screen.getByRole("link", { name: "CSV olarak indir" }).getAttribute("href")).toMatch(/^data:text\/csv/);
    fireEvent.click(screen.getByRole("button", { name: "Geçmişi temizle…" }));
    fireEvent.click(screen.getByRole("button", { name: "Geçmişi sil" }));
    expect(loadLog(storage)).toEqual([]);
    expect(screen.getByText(/henüz bilet atanmadı/)).toBeTruthy();
  });
});
