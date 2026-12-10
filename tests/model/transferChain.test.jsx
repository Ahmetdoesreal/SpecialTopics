// @vitest-environment jsdom
// MODEL-10: a ticket's transfer chain on the reports screen, and CSV export.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventDetail } from "../../apps/reports/src/EventDetail.jsx";
import { LINK_COLORS, TransferChainChart, TransferChainTable } from "../../apps/reports/src/charts/TransferChain.jsx";
import {
  CSV_COLUMNS,
  chainOf,
  csvField,
  csvFileName,
  downloadText,
  holderNames,
  movedTickets,
  transfersCsv,
} from "../../apps/reports/src/data/transferChain.js";

afterEach(cleanup);

const ALICE = "02" + "11".repeat(32);
const BOB = "03" + "22".repeat(32);
const CAROL = "02" + "33".repeat(32);
const MINT = "ab".repeat(32);
const tx = (n) => n.toString(16).padStart(2, "0").repeat(32);
const move = (kind, n, from, to, extra = {}) => ({
  kind,
  txid: tx(n),
  outpoint: `${tx(n)}:0`,
  from_pubkey: from,
  to_pubkey: to,
  at: null,
  block_height: null,
  price: null,
  ...extra,
});

const RESOLD = {
  ticket_id: `${MINT}:0`,
  holder_pubkey: CAROL,
  transfer_count: 2,
  moves: [
    move("assignment", 1, null, ALICE, { at: "2027-05-01T09:00:00Z", block_height: 120 }),
    move("transfer", 2, ALICE, BOB, { price: 18000, at: "2027-05-02T10:30:00Z", block_height: 131 }),
    move("transfer", 3, BOB, CAROL, { price: 20000 }),
  ],
};
const ASSIGNED = { ticket_id: `${MINT}:1`, holder_pubkey: ALICE, transfer_count: 0, moves: [move("assignment", 4, null, ALICE)] };
const FRESH = { ticket_id: `${MINT}:2`, holder_pubkey: null, transfer_count: 0, moves: [] };
const REPORT = {
  generated_at: "2027-05-14T21:00:00Z",
  event_id: "spring",
  transferred: 1,
  transfers: 2,
  tickets: [ASSIGNED, RESOLD, FRESH],
};

// --- The chain ---------------------------------------------------------------------------

describe("chainOf", () => {
  it("walks organizer → holders in chain order", () => {
    const chain = chainOf(RESOLD);
    expect(chain.stops.map((s) => s.pubkey)).toEqual([null, ALICE, BOB, CAROL]);
    expect(chain.links.map((l) => [l.kind, l.from, l.to, l.price])).toEqual([
      ["assignment", 0, 1, null],
      ["transfer", 1, 2, 18000],
      ["transfer", 2, 3, 20000],
    ]);
    expect(chain.links[0]).toMatchObject({ blockHeight: 120, at: "2027-05-01T09:00:00Z", gap: false, self: false });
    expect(chain.consistent).toBe(true);
  });

  it("a ticket that never moved is just the organizer", () => {
    const chain = chainOf(FRESH);
    expect(chain.stops).toEqual([{ pubkey: null, step: 0 }]);
    expect(chain.links).toEqual([]);
    expect(chain.consistent).toBe(true);
  });

  it("marks a move to the same key as self, and keeps it in the chain", () => {
    const ticket = { ...ASSIGNED, transfer_count: 1, moves: [...ASSIGNED.moves, move("transfer", 5, ALICE, ALICE)] };
    const chain = chainOf(ticket);
    expect(chain.links[1].self).toBe(true);
    expect(chain.stops).toHaveLength(3);
    expect(chain.consistent).toBe(true);
  });

  it("flags a missing move and a holder the chain does not end with", () => {
    const gap = chainOf({ ...RESOLD, moves: [RESOLD.moves[0], RESOLD.moves[2]] }); // Alice → Bob is missing
    expect(gap.links.map((l) => l.gap)).toEqual([false, true]);
    expect(gap.consistent).toBe(false);
    expect(chainOf({ ...RESOLD, holder_pubkey: BOB }).consistent).toBe(false);
  });

  it("does not change the report", () => {
    const copy = structuredClone(REPORT);
    REPORT.tickets.forEach(chainOf);
    movedTickets(REPORT);
    transfersCsv(REPORT);
    expect(REPORT).toEqual(copy);
  });
});

describe("holderNames and movedTickets", () => {
  it("names holders by first appearance; the same key keeps its name", () => {
    const back = { ...RESOLD, moves: [...RESOLD.moves, move("transfer", 6, CAROL, ALICE)], holder_pubkey: ALICE };
    const name = holderNames(chainOf(back));
    expect([null, ALICE, BOB, CAROL].map(name)).toEqual(["Düzenleyici", "Sahip 1", "Sahip 2", "Sahip 3"]);
    expect(name("02" + "99".repeat(32))).toBe("?");
  });

  it("lists moved tickets, longest chain first", () => {
    expect(movedTickets(REPORT).map((t) => t.ticket_id)).toEqual([RESOLD.ticket_id, ASSIGNED.ticket_id]);
  });
});

// --- CSV ---------------------------------------------------------------------------------

/** A small RFC 4180 reader, enough to read back what transfersCsv writes. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else field += c;
  }
  return rows;
}

describe("csvField", () => {
  it.each([
    [null, ""],
    [undefined, ""],
    [0, "0"],
    [180.5, "180.5"],
    [Number.NaN, ""],
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["two\nlines", '"two\nlines"'],
    ["=SUM(A1:A9)", "'=SUM(A1:A9)"],
    ["+90", "'+90"],
    ["-1", "'-1"],
    ["@cmd", "'@cmd"],
    ["=1,2", "\"'=1,2\""],
  ])("%j → %j", (value, expected) => {
    expect(csvField(value)).toBe(expected);
  });
});

describe("transfersCsv", () => {
  const text = transfersCsv(REPORT);

  it("starts with a BOM, ends lines with CRLF and has the documented columns", () => {
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text.slice(1).split("\r\n")[0]).toBe(CSV_COLUMNS.join(","));
  });

  it("has a row per move and one per ticket that never moved", () => {
    const [header, ...rows] = parseCsv(text.slice(1));
    const records = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
    expect(records).toHaveLength(1 + 3 + 1); // ASSIGNED, RESOLD, FRESH
    expect(records.map((r) => [r.ticket_id.slice(-2), r.step, r.kind])).toEqual([
      [":1", "1", "assignment"],
      [":0", "1", "assignment"],
      [":0", "2", "transfer"],
      [":0", "3", "transfer"],
      [":2", "0", ""],
    ]);
    expect(records[2]).toMatchObject({
      event_id: "spring",
      from_pubkey: ALICE,
      to_pubkey: BOB,
      price: "18000",
      at: "2027-05-02T10:30:00Z",
      block_height: "131",
      txid: tx(2),
      outpoint: `${tx(2)}:0`,
      current_holder: CAROL,
    });
    expect(records[4]).toMatchObject({ current_holder: "", price: "" });
  });

  it("counts transfers like the report does", () => {
    const rows = parseCsv(text.slice(1)).slice(1);
    expect(rows.filter((r) => r[3] === "transfer")).toHaveLength(REPORT.transfers);
    const transferred = new Set(rows.filter((r) => r[3] === "transfer").map((r) => r[1]));
    expect(transferred.size).toBe(REPORT.transferred);
  });

  it("names the file after the event and the report's day", () => {
    expect(csvFileName(REPORT)).toBe("transfers-spring-20270514.csv");
    expect(csvFileName({ event_id: "jazz" })).toBe("transfers-jazz.csv");
  });
});

describe("downloadText", () => {
  it("clicks a temporary link and frees the blob", async () => {
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = vi.fn(() => "blob:csv");
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      expect(this.download).toBe("a.csv");
      expect(this.getAttribute("href")).toBe("blob:csv");
    });
    try {
      downloadText("a.csv", "x,y\r\n");
      expect(click).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:csv");
      expect(document.querySelector("a[download]")).toBeNull();
      const blob = URL.createObjectURL.mock.calls[0][0];
      expect(blob.type).toBe("text/csv;charset=utf-8");
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
      click.mockRestore();
    }
  });
});

// --- The chart ---------------------------------------------------------------------------

describe("TransferChainChart", () => {
  it("draws one stop per holder and a labelled arrow per move", () => {
    const { container } = render(<TransferChainChart chain={chainOf(RESOLD)} />);
    const svg = screen.getByRole("img", { name: `${RESOLD.ticket_id} biletinin devir zinciri: 3 hareket` });
    expect(svg.querySelectorAll(".chain__stop")).toHaveLength(4);
    const links = within(svg).getAllByRole("button");
    expect(links.map((l) => l.getAttribute("aria-label"))).toEqual([
      "Atama: Düzenleyici → Sahip 1",
      "Devir 1 · 180,00: Sahip 1 → Sahip 2",
      "Devir 2 · 200,00: Sahip 2 → Sahip 3",
    ]);
    expect(links.map((l) => l.querySelector("line").getAttribute("stroke"))).toEqual([
      LINK_COLORS.assignment,
      LINK_COLORS.transfer,
      LINK_COLORS.transfer,
    ]);
    // Two kinds: a legend; the current holder is marked.
    expect(within(screen.getByRole("list", { name: "Gösterge" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Atama",
      "Devir",
    ]);
    expect(container.querySelector('[data-current="true"] text').textContent).toBe("Sahip 3");
    expect(screen.queryByText(/Zincir kayıtlarla tutmuyor/)).toBeNull();
  });

  it("shows a move's transaction on hover and focus", () => {
    render(<TransferChainChart chain={chainOf(RESOLD)} />);
    const [, second] = within(screen.getByRole("img")).getAllByRole("button");
    fireEvent.mouseEnter(second);
    const tip = screen.getByRole("status");
    expect(within(tip).getByText("Devir 1 · 180,00")).toBeTruthy();
    const rows = [...tip.querySelectorAll(".chart__tooltip-row")].map((r) => r.textContent);
    expect(rows).toContain(`İşlem${tx(2).slice(0, 8)}…`);
    expect(rows).toContain("Blok131");
    expect(rows.find((r) => r.startsWith("Zaman"))).toMatch(/2 May.*13:30/); // Istanbul time
    fireEvent.blur(second);
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.focus(within(screen.getByRole("img")).getAllByRole("button")[2]);
    expect(within(screen.getByRole("status")).getByText("Blok").nextSibling.textContent).toBe("onay bekliyor");
  });

  it("dashes a missing move and says the chain does not add up", () => {
    const chain = chainOf({ ...RESOLD, moves: [RESOLD.moves[0], RESOLD.moves[2]] });
    render(<TransferChainChart chain={chain} />);
    const [, broken] = within(screen.getByRole("img")).getAllByRole("button");
    expect(broken.querySelector("line").getAttribute("stroke-dasharray")).toBe("6 4");
    expect(within(broken).getByText("eksik hareket")).toBeTruthy();
    expect(screen.getByText(/Zincir kayıtlarla tutmuyor/)).toBeTruthy();
  });

  it("has no legend for a single kind", () => {
    render(<TransferChainChart chain={chainOf(ASSIGNED)} />);
    expect(screen.queryByRole("list", { name: "Gösterge" })).toBeNull();
    expect(within(screen.getByRole("img")).getByText("Atama")).toBeTruthy();
  });
});

describe("TransferChainTable", () => {
  it("lists every move with names, prices and blocks", () => {
    render(<TransferChainTable chain={chainOf(RESOLD)} />);
    const table = screen.getByRole("table", { name: `${RESOLD.ticket_id} · devir zinciri` });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => [...r.children].map((c) => c.textContent).slice(0, 5))).toEqual([
      ["1", "Atama", "Düzenleyici", "Sahip 1", "—"],
      ["2", "Devir", "Sahip 1", "Sahip 2", "180,00"],
      ["3", "Devir", "Sahip 2", "Sahip 3", "200,00"],
    ]);
    expect(within(rows[0]).getByText("Sahip 1").getAttribute("title")).toBe(ALICE);
    expect(within(rows[2]).getAllByRole("cell").at(-2).textContent).toBe("—");
  });
});

// --- On the event detail -----------------------------------------------------------------

const EVENT = {
  generated_at: REPORT.generated_at,
  event_id: "spring",
  name: "Bahar",
  starts_at: "2027-05-14T18:00:00Z",
  minted: 3,
  transferred: 1,
  used: 0,
  checkins_by_hour: [],
};

async function renderDetail(report = REPORT) {
  const api = { getEventReport: vi.fn().mockResolvedValue(EVENT), getTransferReport: vi.fn().mockResolvedValue(report) };
  const download = vi.fn();
  await act(async () => {
    render(<EventDetail api={api} eventId="spring" onBack={() => {}} download={download} />);
  });
  return { download };
}

describe("event detail", () => {
  it("shows the first moved ticket's chain, then the one picked in the table", async () => {
    await renderDetail();
    expect(screen.getByRole("heading", { name: "Devir zinciri" })).toBeTruthy();
    expect(screen.getByRole("img", { name: new RegExp(`^${ASSIGNED.ticket_id} `) })).toBeTruthy();
    const pick = screen.getByRole("button", { name: `${MINT.slice(0, 8)}…:0 zincirini göster` });
    expect(pick.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(pick);
    expect(pick.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("img", { name: new RegExp(`^${RESOLD.ticket_id} .*3 hareket`) })).toBeTruthy();
    expect(screen.getByText(`Bilet ${MINT.slice(0, 8)}…:0 · 2 devir`)).toBeTruthy();
    // The chain card has its own table view.
    const toggles = screen.getAllByRole("button", { name: "Tablo" });
    fireEvent.click(toggles.at(-1));
    expect(screen.getByRole("table", { name: `${RESOLD.ticket_id} · devir zinciri` })).toBeTruthy();
  });

  it("exports every ticket's moves as CSV", async () => {
    const { download } = await renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "CSV olarak indir" }));
    expect(download).toHaveBeenCalledWith("transfers-spring-20270514.csv", transfersCsv(REPORT));
  });

  it("has no chain card before any ticket moved, and still exports the tickets", async () => {
    const { download } = await renderDetail({ ...REPORT, transferred: 0, transfers: 0, tickets: [FRESH] });
    expect(screen.queryByRole("heading", { name: "Devir zinciri" })).toBeNull();
    expect(screen.getByText("Henüz atanmış bilet yok.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "CSV olarak indir" }));
    expect(download.mock.calls[0][1].split("\r\n")).toHaveLength(3); // header, FRESH, ""
  });

  it("cannot export an event with no tickets", async () => {
    await renderDetail({ ...REPORT, transferred: 0, transfers: 0, tickets: [] });
    expect(screen.getByRole("button", { name: "CSV olarak indir" }).disabled).toBe(true);
  });
});
