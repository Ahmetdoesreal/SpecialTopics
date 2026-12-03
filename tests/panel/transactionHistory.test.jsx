// @vitest-environment jsdom
// PANEL-15: the event's transaction history (every assignment and transfer, from the
// API's transfer report) and the confirmation dialogs for actions that cannot be undone.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpApi } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { AssignmentHistory } from "../../apps/organizer-panel/src/assign/AssignmentHistory.jsx";
import { EventDetail } from "../../apps/organizer-panel/src/events/EventDetail.jsx";
import { HISTORY_PAGE, TransactionHistory } from "../../apps/organizer-panel/src/history/TransactionHistory.jsx";
import { filterRows, historyCounts, historyCsv, historyRows } from "../../apps/organizer-panel/src/history/txHistory.js";
import { ConfirmDialog } from "../../apps/organizer-panel/src/layout/ConfirmDialog.jsx";
import { FlaggedTransfers } from "../../apps/organizer-panel/src/resale/FlaggedTransfers.jsx";
import { openapi } from "./contract.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(openapi, "openapi");
const validReport = ajv.getSchema("openapi#/components/schemas/TransferReport");

const MINT = "ab".repeat(32);
const ALICE = "02" + "aa".repeat(32);
const BOB = "03" + "bb".repeat(32);
const CAROL = "02" + "cc".repeat(32);
const tx = (n) => n.toString(16).padStart(64, "0");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A report as GET /reports/events/{id}/transfers sends it. */
const REPORT = {
  generated_at: "2027-05-14T12:00:00Z",
  event_id: "bahar",
  transferred: 1,
  transfers: 2,
  tickets: [
    {
      ticket_id: `${MINT}:0`,
      holder_pubkey: CAROL,
      transfer_count: 2,
      moves: [
        { kind: "assignment", txid: tx(1), outpoint: `${tx(1)}:0`, from_pubkey: null, to_pubkey: ALICE, at: "2027-05-01T09:00:00Z", block_height: 100, price: 25000 },
        { kind: "transfer", txid: tx(3), outpoint: `${tx(3)}:0`, from_pubkey: ALICE, to_pubkey: BOB, at: "2027-05-03T09:00:00Z", block_height: 120, price: 20000 },
        { kind: "transfer", txid: tx(5), outpoint: `${tx(5)}:0`, from_pubkey: BOB, to_pubkey: CAROL, at: null, block_height: null, price: 20000 },
      ],
    },
    {
      ticket_id: `${MINT}:4`,
      holder_pubkey: BOB,
      transfer_count: 0,
      moves: [
        { kind: "assignment", txid: tx(2), outpoint: `${tx(2)}:0`, from_pubkey: null, to_pubkey: BOB, at: "2027-05-02T09:00:00Z", block_height: 110, price: null },
      ],
    },
    { ticket_id: `${MINT}:7`, holder_pubkey: null, transfer_count: 0, moves: [] },
  ],
};

describe("the fixture", () => {
  it("is a contract TransferReport", () => {
    expect(validReport(REPORT), JSON.stringify(validReport.errors)).toBe(true);
  });
});

describe("history rows", () => {
  it("flattens every ticket's moves, newest first, the unconfirmed one on top", () => {
    const rows = historyRows(REPORT);
    expect(rows.map((r) => [r.number, r.kind, r.txid])).toEqual([
      [1, "transfer", tx(5)],
      [1, "transfer", tx(3)],
      [5, "assignment", tx(2)],
      [1, "assignment", tx(1)],
    ]);
    expect(rows[1]).toMatchObject({ from: ALICE, to: BOB, price: 20000, blockHeight: 120, at: "2027-05-03T09:00:00Z" });
    expect(historyRows(null)).toEqual([]);
  });

  it("orders moves of the same time by block, then ticket, then the later step first", () => {
    const at = "2027-05-01T09:00:00Z";
    const move = (n, height) => ({ kind: "transfer", txid: tx(n), outpoint: `${tx(n)}:0`, from_pubkey: ALICE, to_pubkey: BOB, at, block_height: height, price: 1 });
    const rows = historyRows({
      tickets: [
        { ticket_id: `${MINT}:2`, moves: [move(10, 50), move(11, 50)] },
        { ticket_id: `${MINT}:1`, moves: [move(12, 50), move(13, 51)] },
      ],
    });
    expect(rows.map((r) => r.txid)).toEqual([tx(13), tx(12), tx(11), tx(10)]);
  });

  it("filters by kind and counts", () => {
    const rows = historyRows(REPORT);
    expect(filterRows(rows, "transfer").map((r) => r.txid)).toEqual([tx(5), tx(3)]);
    expect(filterRows(rows, "assignment")).toHaveLength(2);
    expect(filterRows(rows, "all")).toBe(rows);
    expect(historyCounts(rows)).toEqual({ assignments: 2, transfers: 2, tickets: 2 });
  });

  it("exports CSV oldest first, safe for spreadsheets", () => {
    const rows = historyRows(REPORT);
    const lines = historyCsv(rows).trimEnd().split("\r\n");
    expect(lines[0]).toBe("at,block_height,ticket,ticket_id,kind,from_pubkey,to_pubkey,price,txid");
    expect(lines[1]).toBe(`2027-05-01T09:00:00Z,100,1,${MINT}:0,assignment,,${ALICE},25000,${tx(1)}`);
    expect(lines.at(-1)).toBe(`,,1,${MINT}:0,transfer,${BOB},${CAROL},20000,${tx(5)}`);
    const odd = historyCsv([{ ...rows[0], ticketId: '=HYPERLINK("x")', at: "a,b" }]).split("\r\n")[1];
    expect(odd.startsWith(`"a,b",,1,"'=HYPERLINK(""x"")",`)).toBe(true);
  });
});

describe("the transaction history card", () => {
  const EVENT = { id: "bahar", name: "Bahar Şenliği", currency: "TRY" };

  async function open(api) {
    render(<TransactionHistory api={api} event={EVENT} explorer="https://mempool.space/signet/tx/" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İşlem geçmişini göster" })));
  }

  it("loads only when opened and shows every move with keys, price and a link", async () => {
    const api = { getTransferReport: vi.fn().mockResolvedValue(REPORT) };
    render(<TransactionHistory api={api} event={EVENT} />);
    expect(api.getTransferReport).not.toHaveBeenCalled();
    cleanup();
    await open(api);
    expect(api.getTransferReport).toHaveBeenCalledWith("bahar");
    expect(screen.getByText("2 bilette 2 atama, 2 devir. Zincirdeki sıraya göre, en yenisi üstte.")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Bahar Şenliği işlem geçmişi" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.dataset.kind)).toEqual(["transfer", "transfer", "assignment", "assignment"]);
    expect(rows[0].textContent).toContain("Onay bekliyor");
    expect(within(rows[1]).getByRole("rowheader").textContent).toBe("#1");
    expect(rows[1].textContent).toContain("200.00 TRY");
    expect(within(rows[3]).getAllByRole("cell")[2].textContent).toBe("Kulüp"); // the club assigned it
    expect(within(rows[2]).getAllByRole("cell")[4].textContent).toBe("—"); // no price recorded
    expect(within(rows[1]).getByRole("link").getAttribute("href")).toBe(`https://mempool.space/signet/tx/${tx(3)}`);
    const csv = screen.getByRole("link", { name: "CSV olarak indir" });
    expect(csv.getAttribute("download")).toBe("islem-gecmisi-bahar.csv");
    expect(decodeURIComponent(csv.getAttribute("href"))).toContain(`,assignment,,${ALICE},25000,`);
  });

  it("filters by kind and pages long histories", async () => {
    const many = {
      tickets: Array.from({ length: HISTORY_PAGE + 5 }, (_, i) => ({
        ticket_id: `${MINT}:${i}`,
        moves: [{ kind: "assignment", txid: tx(i + 1), outpoint: `${tx(i + 1)}:0`, from_pubkey: null, to_pubkey: ALICE, at: `2027-05-01T09:${String(i).padStart(2, "0")}:00Z`, block_height: 100 + i, price: 1000 }],
      })),
    };
    many.tickets[0].moves.push({ ...many.tickets[0].moves[0], kind: "transfer", txid: tx(99), at: "2027-05-02T00:00:00Z" });
    await open({ getTransferReport: vi.fn().mockResolvedValue(many) });
    const count = () => within(screen.getByRole("table")).getAllByRole("row").length - 1;
    expect(count()).toBe(HISTORY_PAGE);
    fireEvent.click(screen.getByRole("button", { name: "Daha fazla göster (6)" }));
    expect(count()).toBe(HISTORY_PAGE + 6);
    fireEvent.change(screen.getByLabelText("Tür"), { target: { value: "transfer" } });
    expect(count()).toBe(1);
    fireEvent.change(screen.getByLabelText("Tür"), { target: { value: "assignment" } });
    expect(count()).toBe(HISTORY_PAGE); // a new filter starts on the first page
  });

  it("says when there is nothing yet, and when a filter leaves nothing", async () => {
    await open({ getTransferReport: vi.fn().mockResolvedValue({ ...REPORT, tickets: [REPORT.tickets[2]] }) });
    expect(screen.getByText("Bu etkinlikte henüz atama ya da devir yok.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "CSV olarak indir" })).toBeNull();
    cleanup();
    await open({ getTransferReport: vi.fn().mockResolvedValue({ tickets: [REPORT.tickets[1]] }) });
    fireEvent.change(screen.getByLabelText("Tür"), { target: { value: "transfer" } });
    expect(screen.getByText("Bu türde işlem yok.")).toBeTruthy();
  });

  it("explains a refused token and loads again on retry", async () => {
    const getTransferReport = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 401, code: "missing_token", title: "Unauthorized" }))
      .mockResolvedValue(REPORT);
    await open({ getTransferReport });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("İşlem geçmişi alınamadı.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(getTransferReport).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("refreshes, and drops an answer that arrives after the event changed", async () => {
    let resolveSlow;
    const getTransferReport = vi.fn((id) =>
      id === "bahar" ? Promise.resolve(REPORT) : new Promise((resolve) => (resolveSlow = resolve)),
    );
    const KIS = { id: "kis", name: "Kış", currency: "TRY" };
    const { rerender } = render(<TransactionHistory api={{ getTransferReport }} event={EVENT} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İşlem geçmişini göster" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yenile" })));
    expect(getTransferReport).toHaveBeenCalledTimes(2);

    rerender(<TransactionHistory api={{ getTransferReport }} event={KIS} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İşlem geçmişini göster" })));
    expect(screen.getByText("İşlem geçmişi yükleniyor…")).toBeTruthy();
    rerender(<TransactionHistory api={{ getTransferReport }} event={EVENT} />);
    await act(async () => resolveSlow(REPORT)); // Kış's answer, too late
    expect(screen.getByRole("button", { name: "İşlem geçmişini göster" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("is on the event detail with the mock API's report of real assignments and approvals", async () => {
    const api = createMockApi({ mintStepMs: 0, latencyMs: 0 });
    const event = await api.createEvent({
      name: "Bahar",
      starts_at: "2030-05-14T15:00:00Z",
      ends_at: "2030-05-14T20:00:00Z",
      capacity: 3,
      price: 10000,
      currency: "TRY",
      resale_cap: 10000,
    });
    await api.mintEvent(event.id, { idempotencyKey: "k" });
    for (let i = 0; i < 20 && (await api.getEvent(event.id)).status !== "minted"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      await api.mintEvent(event.id, { idempotencyKey: "k" });
    }
    const [first, second] = await api.listTickets({ event_id: event.id });
    await api.assignTicket(first.id, ALICE);
    await api.assignTicket(second.id, BOB);
    const flagged = {
      id: "00000000-0000-4000-8000-000000000001",
      ticket_id: first.id,
      from_pubkey: ALICE,
      to_pubkey: CAROL,
      price: 9000,
      currency: "TRY",
      status: "flagged",
      transfer_number: 1,
      created_at: "2030-05-01T10:00:00Z",
      psbt: "cHNidP8BAA==",
      txid: tx(77),
      flags: [{ code: "rapid_resale", message: "" }],
      flagged_at: "2030-05-01T10:00:30Z",
    };
    api.addTransfer(flagged);
    await api.approveTransfer(flagged.id);
    const report = await api.getTransferReport(event.id);
    expect(validReport(report), JSON.stringify(validReport.errors)).toBe(true);
    expect(report).toMatchObject({ transferred: 1, transfers: 1 });

    render(<EventDetail api={api} events={[await api.getEvent(event.id)]} pollMs={0} explorer={null} />);
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İşlem geçmişini göster" })));
    const rows = within(screen.getByRole("table", { name: "Bahar işlem geçmişi" })).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.dataset.kind).sort()).toEqual(["assignment", "assignment", "transfer"]);
    const transferRow = rows.find((r) => r.dataset.kind === "transfer");
    expect(transferRow.textContent).toContain("90.00 TRY");
    await expect(api.getTransferReport("nope")).rejects.toMatchObject({ status: 404 });
  });

  it("asks the report endpoint with the organizer token", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(REPORT), { status: 200 }));
    const report = await createHttpApi({ fetch, getToken: () => "secret" }).getTransferReport("bahar şenliği");
    expect(report).toEqual(REPORT);
    expect(fetch.mock.calls[0][0]).toBe("/api/reports/events/bahar%20%C5%9Fenli%C4%9Fi/transfers");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "GET", headers: expect.objectContaining({ Authorization: "Bearer secret" }) });
  });
});

describe("confirmation dialogs", () => {
  function Harness({ tone, busy = false, onConfirm = vi.fn(), onCancel = vi.fn(), open = true }) {
    return (
      <>
        <button type="button">Açan düğme</button>
        <ConfirmDialog open={open} tone={tone} busy={busy} title="Silinsin mi?" confirmLabel="Sil" onConfirm={onConfirm} onCancel={onCancel}>
          <p>Geri alınamaz.</p>
        </ConfirmDialog>
      </>
    );
  }

  it("is a labelled dialog that starts on Vazgeç for a danger action and on the action otherwise", () => {
    const { rerender } = render(<Harness tone="danger" open={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<Harness tone="danger" />);
    const dialog = screen.getByRole("dialog", { name: "Silinsin mi?" });
    expect(dialog.getAttribute("aria-describedby")).toBe(within(dialog).getByText("Geri alınamaz.").parentElement.id);
    expect(document.activeElement.textContent).toBe("Vazgeç");
    cleanup();
    render(<Harness tone="primary" />);
    expect(document.activeElement.textContent).toBe("Sil");
  });

  it("gives focus back to the button that opened it", () => {
    const { rerender } = render(<Harness tone="danger" open={false} />);
    const opener = screen.getByRole("button", { name: "Açan düğme" });
    opener.focus();
    rerender(<Harness tone="danger" />);
    expect(document.activeElement).not.toBe(opener);
    rerender(<Harness tone="danger" open={false} />);
    expect(document.activeElement).toBe(opener);
  });

  it("Escape cancels, but not while the action runs", () => {
    const onCancel = vi.fn();
    const { rerender } = render(<Harness tone="danger" onCancel={onCancel} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(<Harness tone="danger" onCancel={onCancel} busy />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    for (const button of within(screen.getByRole("dialog")).getAllByRole("button")) expect(button.disabled).toBe(true);
  });

  it("uses the browser's modal dialog where there is one", () => {
    const showModal = vi.fn(function () {
      this.setAttribute("open", "");
    });
    const close = vi.fn(function () {
      this.removeAttribute("open");
    });
    Object.assign(HTMLDialogElement.prototype, { showModal, close });
    try {
      const { rerender } = render(<Harness tone="danger" />);
      expect(showModal).toHaveBeenCalledTimes(1);
      rerender(<Harness tone="danger" open={false} />);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      delete HTMLDialogElement.prototype.showModal;
      delete HTMLDialogElement.prototype.close;
    }
  });

  it("asks before clearing the assignment history, and Vazgeç keeps it", () => {
    const onClear = vi.fn();
    const entries = [{ ticket_id: `${MINT}:0`, holder_pubkey: ALICE, mode: "single", at: "2027-05-01T09:00:00Z", txid: null }];
    render(<AssignmentHistory entries={entries} explorer="" onClear={onClear} />);
    fireEvent.click(screen.getByRole("button", { name: "Geçmişi temizle…" }));
    const dialog = screen.getByRole("dialog", { name: "Atama geçmişi silinsin mi?" });
    expect(dialog.textContent).toContain("1 atama kaydı silinecek");
    fireEvent.click(within(dialog).getByRole("button", { name: "Vazgeç" }));
    expect(onClear).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Geçmişi temizle…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Geçmişi sil" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("asks before deciding a flagged transfer and stays open while the decision runs", async () => {
    const api = createMockApi({ now: () => Date.parse("2027-05-01T11:00:00Z") });
    api.addTransfer({
      id: "00000000-0000-4000-8000-000000000001",
      ticket_id: `${MINT}:1`,
      from_pubkey: ALICE,
      to_pubkey: BOB,
      price: 15000,
      currency: "TRY",
      status: "flagged",
      transfer_number: 1,
      created_at: "2027-05-01T10:01:00Z",
      psbt: "cHNidP8BAA==",
      txid: tx(1),
      flags: [{ code: "rapid_resale", message: "" }],
      flagged_at: "2027-05-01T10:01:30Z",
    });
    let finish;
    api.rejectTransfer = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    render(<FlaggedTransfers api={api} events={[{ id: "bahar", name: "Bahar", mint_txid: MINT, status: "minted" }]} pollMs={0} explorer="" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Reddet…" }));
    const dialog = screen.getByRole("dialog", { name: "Devir reddedilsin mi?" });
    expect(document.activeElement.textContent).toBe("Vazgeç"); // reject is the danger action
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Reddet" })));
    expect(within(dialog).getByRole("button", { name: "Reddet" }).getAttribute("aria-busy")).toBe("true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy(); // not abandoned mid-request
    await act(async () => finish({ status: "rejected" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
