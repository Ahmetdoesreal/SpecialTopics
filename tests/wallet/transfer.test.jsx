// @vitest-environment jsdom
// WALLET-10: transfer request with the buyer's key and price, against the contract.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createMockWalletApi } from "../../apps/wallet/src/api/mockWalletApi.js";
import { ApiError, NetworkError, createWalletApi } from "../../apps/wallet/src/api/walletApi.js";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";
import { TransferForm } from "../../apps/wallet/src/transfers/TransferForm.jsx";
import {
  RULE_TEXT,
  checkTransferForm,
  formatMoney,
  parseMoney,
  serverErrors,
  ticketBlock,
  transfersLeft,
} from "../../apps/wallet/src/transfers/transferRules.js";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(parse(readFileSync(resolve(contracts, "openapi.yaml"), "utf8")), "openapi");
const validate = {
  input: ajv.getSchema("openapi#/components/schemas/TransferInput"),
  request: ajv.getSchema("openapi#/components/schemas/TransferRequest"),
  problem: ajv.compile(JSON.parse(readFileSync(resolve(contracts, "schemas/error.schema.json"), "utf8"))),
};
function assertValid(check, value) {
  if (!check(value)) throw new Error(`${ajv.errorsText(check.errors)}\n${JSON.stringify(value)}`);
}

const MINE = "02" + "ab".repeat(32);
const BUYER = "03c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const EVENT = {
  id: "bahar-senligi-2027",
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 20000,
  status: "minted",
  max_transfers: 3,
  mint_txid: "e1".repeat(32),
};
const TICKET = {
  id: `${"e1".repeat(32)}:4`,
  event_id: EVENT.id,
  outpoint: `${"f0".repeat(32)}:0`,
  status: "assigned",
  holder_pubkey: MINE,
  transfer_count: 1,
  checked_in_at: null,
};
const withEvent = (ticket = TICKET) => ({ ...ticket, event: EVENT });

afterEach(cleanup);

// --- Rules ---------------------------------------------------------------------------

describe("transfer rules", () => {
  it.each([
    ["200", 20000],
    ["199,99", 19999],
    ["199.9", 19990],
    [" 0 ", 0],
    ["", null],
    ["-5", null],
    ["1,234", null],
    ["12.345", null],
    ["abc", null],
  ])("parseMoney(%j) = %j", (text, minor) => {
    expect(parseMoney(text)).toBe(minor);
  });

  it("formats prices in the event currency", () => {
    expect(formatMoney(20000, "TRY").replace(/\s/g, " ")).toMatch(/200,00/);
  });

  it("blocks used, void, unassigned and exhausted tickets", () => {
    expect(ticketBlock(TICKET, EVENT)).toBeNull();
    expect(ticketBlock({ ...TICKET, status: "used" }, EVENT)).toBe("ticket_used");
    expect(ticketBlock({ ...TICKET, checked_in_at: "2027-05-14T18:00:00Z" }, EVENT)).toBe("ticket_used");
    expect(ticketBlock({ ...TICKET, status: "void" }, EVENT)).toBe("ticket_void");
    expect(ticketBlock({ ...TICKET, status: "unassigned" }, EVENT)).toBe("ticket_unassigned");
    expect(ticketBlock({ ...TICKET, transfer_count: 3 }, EVENT)).toBe("max_transfers_reached");
    expect(transfersLeft(TICKET, EVENT)).toBe(2);
    expect(transfersLeft(TICKET, undefined)).toBe(2); // the contract default of 3
  });

  it.each([
    [{ keyText: "", priceText: "" }, { to_pubkey: "required", price: "required" }],
    [{ keyText: "04" + "ab".repeat(64), priceText: "10" }, { to_pubkey: "invalid_pubkey" }],
    [{ keyText: MINE.toUpperCase(), priceText: "10" }, { to_pubkey: "same_holder" }],
    [{ keyText: BUYER, priceText: "10 TL" }, { price: "invalid_money" }],
    [{ keyText: BUYER, priceText: "200,01" }, { price: "price_above_resale_cap" }],
  ])("form %j has errors %j", (form, errors) => {
    const check = checkTransferForm(form, TICKET, EVENT);
    expect(check.ok).toBe(false);
    expect(check.errors).toEqual(errors);
  });

  it("an event whose cap is above the price still refuses more than the price", () => {
    const loose = { ...EVENT, resale_cap: 30000 };
    expect(checkTransferForm({ keyText: BUYER, priceText: "260" }, TICKET, loose).errors).toEqual({
      price: "price_above_original",
    });
  });

  it("a valid form gives the contract body", () => {
    const check = checkTransferForm({ keyText: ` ${BUYER.toUpperCase()} `, priceText: "200" }, TICKET, EVENT);
    expect(check).toEqual({ ok: true, errors: {}, body: { to_pubkey: BUYER, price: 20000 } });
    assertValid(validate.input, check.body);
  });

  it("maps server problems to field texts", () => {
    const rule = new ApiError(422, {
      code: "rule_violation",
      errors: [
        { field: "", code: "ticket_used", message: "x" },
        { field: "/price", code: "price_above_resale_cap", message: "x" },
      ],
    });
    expect(serverErrors(rule)).toEqual({ "": RULE_TEXT.ticket_used, price: RULE_TEXT.price_above_resale_cap });
    expect(serverErrors(new ApiError(409, { code: "transfer_pending", detail: "x" }))).toEqual({
      "": RULE_TEXT.transfer_pending,
    });
    expect(serverErrors(new ApiError(500, { title: "Server error" }))).toEqual({ "": "Server error" });
    expect(serverErrors(new ApiError(502, null))).toBeNull();
  });
});

// --- API client and mock ------------------------------------------------------------------

describe("requestTransfer", () => {
  const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });

  it("posts the contract body to the ticket's transfers", async () => {
    const created = { id: "8f14e45f-ceea-467e-a6b4-1f2c3d4e5f60" };
    const fetch = vi.fn().mockResolvedValue(json(201, created));
    const api = createWalletApi({ fetch });
    expect(await api.requestTransfer(TICKET.id, { to_pubkey: BUYER, price: 0 })).toEqual(created);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`/api/tickets/${encodeURIComponent(TICKET.id)}/transfers`);
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ to_pubkey: BUYER, price: 0 });
  });

  it("throws the problem for refusals", async () => {
    const problem = { type: "/problems/rule-violation", title: "Resale rule violated", status: 422, code: "rule_violation", errors: [] };
    const api = createWalletApi({ fetch: vi.fn().mockResolvedValue(json(422, problem)) });
    const error = await api.requestTransfer(TICKET.id, { to_pubkey: BUYER, price: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem).toEqual(problem);
  });

  it("mock: accepted requests match the contract; refusals are contract problems", async () => {
    const api = createMockWalletApi({
      tickets: [TICKET, { ...TICKET, id: `${"e1".repeat(32)}:5`, status: "used" }],
      events: [EVENT],
      now: () => new Date("2027-05-01T10:00:00.123Z"),
      newId: () => "8f14e45f-ceea-467e-a6b4-1f2c3d4e5f60",
    });
    const request = await api.requestTransfer(TICKET.id, { to_pubkey: BUYER, price: 20000 });
    assertValid(validate.request, request);
    expect(request).toMatchObject({
      from_pubkey: MINE,
      status: "pending",
      transfer_number: 2,
      currency: "TRY",
      created_at: "2027-05-01T10:00:00Z",
    });
    const failures = await Promise.all([
      api.requestTransfer(TICKET.id, { to_pubkey: BUYER, price: 1 }), // pending already
      api.requestTransfer(`${"e1".repeat(32)}:5`, { to_pubkey: MINE, price: 99999 }),
      api.requestTransfer(TICKET.id, { to_pubkey: "nope", price: -1, extra: 1 }),
      api.requestTransfer(`${"aa".repeat(32)}:0`, { to_pubkey: BUYER, price: 1 }),
    ].map((p) => p.catch((e) => e)));
    expect(failures.map((e) => e.status)).toEqual([409, 422, 422, 404]);
    expect(failures[1].problem.errors.map((e) => e.code)).toEqual([
      "ticket_used",
      "price_above_resale_cap",
      "same_holder",
    ]);
    expect(failures[2].problem.code).toBe("validation_failed");
    for (const failure of failures) assertValid(validate.problem, failure.problem);
    expect(api.transferRequests()).toHaveLength(1);
  });
});

// --- Screens ----------------------------------------------------------------------------

describe("ticket card", () => {
  it("offers Devret only for tickets that can still move", async () => {
    const tickets = [
      TICKET,
      { ...TICKET, id: `${"e1".repeat(32)}:5`, transfer_count: 3 },
      { ...TICKET, id: `${"e1".repeat(32)}:6`, status: "used" },
    ];
    const api = { listTickets: vi.fn().mockResolvedValue(tickets), getEvent: vi.fn().mockResolvedValue(EVENT) };
    const onTransfer = vi.fn();
    render(<TicketList api={api} publicKey={MINE} onTransfer={onTransfer} />);
    const buttons = await screen.findAllByRole("button", { name: "Devret" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onTransfer).toHaveBeenCalledWith(expect.objectContaining({ id: TICKET.id, event: EVENT }));
  });
});

describe("TransferForm", () => {
  function mockApi() {
    return createMockWalletApi({
      tickets: [TICKET],
      events: [EVENT],
      newId: () => "8f14e45f-ceea-467e-a6b4-1f2c3d4e5f60",
    });
  }

  const keyField = () => screen.getByLabelText("Alıcının cüzdan anahtarı");
  const priceField = () => screen.getByLabelText("Fiyat (TRY)");
  const send = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Devir isteği gönder" })));

  it("shows the limits up front", () => {
    render(<TransferForm ticket={withEvent()} api={mockApi()} onClose={() => {}} />);
    expect(screen.getByText(/kalan devir hakkı 2\/3/)).toBeTruthy();
    expect(screen.getByText(/En çok .*200,00.*Hediye için 0/)).toBeTruthy();
    expect(screen.getByText(/parayı almadan devretmeyin/)).toBeTruthy();
  });

  it("checks the fields before sending", async () => {
    const api = mockApi();
    const spy = vi.spyOn(api, "requestTransfer");
    render(<TransferForm ticket={withEvent()} api={api} onClose={() => {}} />);
    await send();
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getAllByText(RULE_TEXT.required)).toHaveLength(2);
    fireEvent.change(keyField(), { target: { value: MINE } });
    fireEvent.change(priceField(), { target: { value: "250" } });
    expect(screen.getByText(RULE_TEXT.same_holder)).toBeTruthy();
    expect(screen.getByText(RULE_TEXT.price_above_resale_cap)).toBeTruthy();
    expect(priceField().getAttribute("aria-invalid")).toBe("true");
  });

  it("sends a gift and shows the pending request", async () => {
    const api = mockApi();
    const onRequested = vi.fn();
    const onClose = vi.fn();
    render(<TransferForm ticket={withEvent()} api={api} onClose={onClose} onRequested={onRequested} />);
    fireEvent.change(keyField(), { target: { value: BUYER } });
    fireEvent.change(priceField(), { target: { value: "0" } });
    await send();
    expect(onRequested).toHaveBeenCalledWith(expect.objectContaining({ to_pubkey: BUYER, price: 0 }));
    expect(screen.getByText("İstek alındı, beklemede.")).toBeTruthy();
    const facts = document.querySelector(".wallet__facts");
    expect(within(facts).getByText("Hediye")).toBeTruthy();
    expect(within(facts).getByText("03c604…9ee5")).toBeTruthy();
    expect(within(facts).getByText(/2\. devir/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Biletlerime dön" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows the server's refusal on the right field", async () => {
    const api = mockApi();
    await api.requestTransfer(TICKET.id, { to_pubkey: BUYER, price: 100 }); // already pending
    render(<TransferForm ticket={withEvent()} api={api} onClose={() => {}} />);
    fireEvent.change(keyField(), { target: { value: BUYER } });
    fireEvent.change(priceField(), { target: { value: "150" } });
    await send();
    expect(screen.getByText("Devir isteği reddedildi.")).toBeTruthy();
    expect(screen.getByText(RULE_TEXT.transfer_pending)).toBeTruthy();

    const strict = {
      requestTransfer: vi.fn().mockRejectedValue(
        new ApiError(422, {
          code: "rule_violation",
          errors: [{ field: "/price", code: "price_above_original", message: "x" }],
        }),
      ),
    };
    cleanup();
    render(<TransferForm ticket={withEvent()} api={strict} onClose={() => {}} />);
    fireEvent.change(keyField(), { target: { value: BUYER } });
    fireEvent.change(priceField(), { target: { value: "150" } });
    await send();
    expect(screen.getByText(RULE_TEXT.price_above_original)).toBeTruthy();
    // Editing the field clears the server's message.
    fireEvent.change(priceField(), { target: { value: "100" } });
    expect(screen.queryByText(RULE_TEXT.price_above_original)).toBeNull();
  });

  it("reports a network failure", async () => {
    const api = { requestTransfer: vi.fn().mockRejectedValue(new NetworkError(new Error("x"))) };
    render(<TransferForm ticket={withEvent()} api={api} onClose={() => {}} />);
    fireEvent.change(keyField(), { target: { value: BUYER } });
    fireEvent.change(priceField(), { target: { value: "100" } });
    await send();
    expect(screen.getByText(/Sunucuya ulaşılamadı/)).toBeTruthy();
  });

  describe("scanning the buyer's key", () => {
    let play;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    });
    afterEach(() => {
      vi.useRealTimers();
      play.mockRestore();
    });

    it("fills the key from the QR and turns the camera off", async () => {
      const track = { stop: vi.fn() };
      let frame = null;
      const cameraProps = {
        mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
        secureContext: true,
        scannerProps: { capture: () => frame, decode: (text) => text, intervalMs: 100 },
      };
      render(<TransferForm ticket={withEvent()} api={mockApi()} onClose={() => {}} cameraProps={cameraProps} />);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Alıcının QR'ını okut" })));
      expect(cameraProps.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
      frame = ` ${BUYER.toUpperCase()}`;
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(keyField().value).toBe(BUYER);
      expect(track.stop).toHaveBeenCalled();
      expect(screen.queryByLabelText("Alıcı anahtarı QR tarayıcı")).toBeNull();
    });

    it("explains a refused camera and lets the holder paste instead", async () => {
      const denied = Object.assign(new Error("no"), { name: "NotAllowedError" });
      const cameraProps = { mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(denied) }, secureContext: true };
      render(<TransferForm ticket={withEvent()} api={mockApi()} onClose={() => {}} cameraProps={cameraProps} />);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Alıcının QR'ını okut" })));
      expect(screen.getByText(/elle yapıştırabilirsiniz/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Taramayı kapat" }));
      expect(screen.getByRole("button", { name: "Alıcının QR'ını okut" })).toBeTruthy();
    });
  });
});
