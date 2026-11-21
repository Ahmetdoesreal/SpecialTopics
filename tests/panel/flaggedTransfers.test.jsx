// @vitest-environment jsdom
// PANEL-13: flagged transfers (API-08) listed for the organizer, approved or rejected.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createHttpApi } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { FLAG_TEXT, FlaggedTransfers, decisionError } from "../../apps/organizer-panel/src/resale/FlaggedTransfers.jsx";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(parse(readFileSync(resolve(contracts, "openapi.yaml"), "utf8")), "openapi");
const validRequest = ajv.getSchema("openapi#/components/schemas/TransferRequest");

const MINT = "ab".repeat(32);
const ALICE = "02" + "aa".repeat(32);
const BOB = "03" + "bb".repeat(32);
const EVENTS = [{ id: "bahar", name: "Bahar Şenliği", mint_txid: MINT, status: "minted" }];

function transfer(n, extra = {}) {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`,
    ticket_id: `${MINT}:${n}`,
    from_pubkey: ALICE,
    to_pubkey: BOB,
    price: 15000,
    currency: "TRY",
    status: "flagged",
    transfer_number: 1,
    created_at: `2027-05-01T10:0${n}:00Z`,
    psbt: "cHNidP8BAA==",
    txid: `${n}`.repeat(64).slice(0, 64),
    flags: [{ code: "rapid_resale", message: "moved 5 minutes ago" }],
    flagged_at: `2027-05-01T10:0${n}:30Z`,
    ...extra,
  };
}

function mockWith(...transfers) {
  const api = createMockApi({ now: () => Date.parse("2027-05-01T11:00:00Z") });
  for (const t of transfers) api.addTransfer(t);
  return api;
}

async function show(api, props = {}) {
  render(<FlaggedTransfers api={api} events={EVENTS} pollMs={0} explorer="" {...props} />);
  await act(async () => {});
}

afterEach(cleanup);

describe("the fixture is a contract TransferRequest", () => {
  it("validates", () => {
    expect(validRequest(transfer(1)), JSON.stringify(validRequest.errors)).toBe(true);
  });
});

describe("FlaggedTransfers", () => {
  it("lists flagged requests with event, ticket, keys, price and the reasons", async () => {
    const api = mockWith(
      transfer(1),
      transfer(2, { flags: [{ code: "bounce_back", message: "" }, { code: "bulk_buyer", message: "" }] }),
      transfer(3, { status: "completed" }),
    );
    await show(api);
    const items = within(screen.getByRole("list", { name: "Onay bekleyen devirler" })).getAllByRole("listitem", {
      name: undefined,
    });
    const rows = items.filter((li) => li.dataset.transfer);
    expect(rows.map((li) => li.dataset.transfer)).toEqual([transfer(1).id, transfer(2).id]);
    expect(within(rows[0]).getByText("Bahar Şenliği · #2")).toBeTruthy();
    expect(within(rows[0]).getByText(/150\.00 TRY/)).toBeTruthy();
    expect(within(rows[0]).getByText(FLAG_TEXT.rapid_resale)).toBeTruthy();
    expect(within(rows[1]).getByText(FLAG_TEXT.bounce_back)).toBeTruthy();
    expect(within(rows[1]).getByText(FLAG_TEXT.bulk_buyer)).toBeTruthy();
  });

  it("says when nothing waits", async () => {
    await show(mockWith());
    expect(screen.getByText("Onay bekleyen devir yok.")).toBeTruthy();
  });

  it("does not ask the API without a token", async () => {
    const api = { listTransfers: vi.fn() };
    await show(api, { enabled: false });
    expect(api.listTransfers).not.toHaveBeenCalled();
    expect(screen.getByText(/organizatör anahtarını girin/)).toBeTruthy();
  });

  it("approves after a confirmation step", async () => {
    const api = mockWith(transfer(1));
    const approve = vi.spyOn(api, "approveTransfer");
    await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Onayla…" }));
    expect(approve).not.toHaveBeenCalled();
    expect(screen.getByText(/Bu geri alınamaz/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Onayla ve yayınla" })));
    expect(approve).toHaveBeenCalledWith(transfer(1).id);
    expect(screen.getByText("Devir onaylandı.")).toBeTruthy();
    expect(screen.getByText("Onay bekleyen devir yok.")).toBeTruthy();
    const { items } = await api.listTransfers({ status: "completed" });
    expect(validRequest(items[0]), JSON.stringify(validRequest.errors)).toBe(true);
  });

  it("can back out of a decision", async () => {
    const api = mockWith(transfer(1));
    const reject = vi.spyOn(api, "rejectTransfer");
    await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Reddet…" }));
    fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    expect(reject).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reddet…" })).toBeTruthy();
  });

  it("rejects and the ticket stays with its holder", async () => {
    const api = mockWith(transfer(1), transfer(2));
    await show(api);
    const first = screen.getAllByRole("listitem").find((li) => li.dataset.transfer === transfer(1).id);
    fireEvent.click(within(first).getByRole("button", { name: "Reddet…" }));
    await act(async () => fireEvent.click(within(first).getByRole("button", { name: "Reddet" })));
    expect(screen.getByText("Devir reddedildi.")).toBeTruthy();
    const left = screen.getAllByRole("listitem").filter((li) => li.dataset.transfer);
    expect(left.map((li) => li.dataset.transfer)).toEqual([transfer(2).id]);
    expect((await api.listTransfers({ status: "rejected" })).items).toHaveLength(1);
  });

  it("explains a chain failure and keeps the request", async () => {
    const api = mockWith(transfer(1));
    api.approveTransfer = vi.fn(async () => {
      throw new ApiError({ status: 502, code: "chain_error", title: "Chain operation failed" });
    });
    await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Onayla…" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Onayla ve yayınla" })));
    expect(screen.getByText(/istek onay bekliyor olarak kaldı/)).toBeTruthy();
    expect(screen.getAllByRole("listitem").some((li) => li.dataset.transfer === transfer(1).id)).toBe(true);
  });

  it("shows a load failure with a retry", async () => {
    const api = { listTransfers: vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockResolvedValue({ items: [] }) };
    await show(api);
    expect(screen.getByText("Bayraklı devirler alınamadı.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(screen.getByText("Onay bekleyen devir yok.")).toBeTruthy();
  });
});

describe("decisionError", () => {
  const err = (status, code) => new ApiError({ status, code, title: "x" });
  it.each([
    [409, "transfer_not_flagged", /başka bir organizatör/],
    [404, "not_found", /başka bir organizatör/],
    [409, "ticket_changed", /başka bir işlemle taşındı/],
    [422, "rule_violation", /kurallara uymuyor/],
    [502, "chain_error", /tekrar deneyin/],
  ])("%i %s", (status, code, text) => {
    expect(decisionError(err(status, code), "approve").message).toMatch(text);
  });
});

describe("HTTP client", () => {
  it("calls the organizer endpoints with the bearer token", async () => {
    const calls = [];
    const fetch = vi.fn(async (url, init) => {
      calls.push([url, init.method, init.headers.Authorization]);
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    const api = createHttpApi({ fetch, getToken: () => "secret" });
    await api.listTransfers({ status: "flagged" });
    await api.approveTransfer("a b");
    await api.rejectTransfer("c");
    expect(calls).toEqual([
      ["/api/transfers?status=flagged", "GET", "Bearer secret"],
      ["/api/transfers/a%20b/approve", "POST", "Bearer secret"],
      ["/api/transfers/c/reject", "POST", "Bearer secret"],
    ]);
  });
});
