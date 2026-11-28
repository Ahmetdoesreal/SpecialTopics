// @vitest-environment jsdom
// WALLET-12: the buyer's side of a transfer: follow it by its code until confirmed.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockWalletApi } from "../../apps/wallet/src/api/mockWalletApi.js";
import { ApiError, NetworkError } from "../../apps/wallet/src/api/walletApi.js";
import { deriveHolderKey } from "../../apps/wallet/src/keys/keys.js";
import {
  INCOMING_KEY_PREFIX,
  MAX_FOLLOWED,
  loadFollowed,
  nextCheckMs,
  parseTransferRef,
  receiveErrorText,
  receiveState,
  saveFollowed,
  stateText,
  transferShareText,
} from "../../apps/wallet/src/transfers/incoming.js";
import { ReceiveTransfer } from "../../apps/wallet/src/transfers/ReceiveTransfer.jsx";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";
import { TransferForm } from "../../apps/wallet/src/transfers/TransferForm.jsx";
import { signTransferPsbt } from "../../apps/wallet/src/transfers/transferPsbt.js";
import { formatMoney } from "../../apps/wallet/src/transfers/transferRules.js";
import { memoryStorage } from "./memoryStorage.js";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BUYER = "03c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const OTHER = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const ID = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const TXID = "ab".repeat(32);
const OUTPOINT = `${"f0".repeat(32)}:1`;

let seller; // the holder selling the ticket: { publicKey, privateKey }
beforeAll(async () => {
  seller = await deriveHolderKey(PHRASE);
});
afterEach(cleanup);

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
const ticket = () => ({
  id: `${"e1".repeat(32)}:4`,
  event_id: EVENT.id,
  outpoint: OUTPOINT,
  status: "assigned",
  holder_pubkey: seller.publicKey,
  transfer_count: 0,
  lock_height: 250_123,
  checked_in_at: null,
});

const transfer = (overrides = {}) => ({
  id: ID,
  ticket_id: `${"e1".repeat(32)}:4`,
  from_pubkey: OTHER,
  to_pubkey: BUYER,
  price: 15000,
  currency: "TRY",
  status: "pending",
  transfer_number: 1,
  created_at: "2027-05-01T10:00:00Z",
  ...overrides,
});
const PRICE = formatMoney(15000, "TRY");
const withTx = (blockHeight) => ({
  history: [{ kind: "transfer", txid: TXID, outpoint: `${TXID}:0`, spent: false, ...(blockHeight ? { block_height: blockHeight } : {}) }],
});

// --- The code ---------------------------------------------------------------------------

describe("parseTransferRef", () => {
  it.each([
    [ID, ID],
    [ID.toUpperCase(), ID],
    [`  ${ID}\n`, ID],
    [transferShareText(ID), ID],
    [`https://wallet.example/transfers/${ID}`, ID],
    [`https://wallet.example/?transfer=${ID}&x=${ID}`, ID], // the same id twice is fine
  ])("reads %j", (text, id) => {
    expect(parseTransferRef(text)).toBe(id);
  });

  it.each([
    ["", "empty"],
    ["1b4e28ba-2fa1-41d2-883f", "too short"],
    [`${ID} ${"2c5f39cb-3ab2-42e3-994a-1127e4ddb538"}`, "two different ids"],
    ["x".repeat(600) + ID, "too long"],
    [null, "not text"],
  ])("refuses %j (%s)", (text) => {
    expect(parseTransferRef(text)).toBe(null);
  });

  it("is what the seller shows", () => {
    expect(transferShareText(ID)).toBe(`campus-transfer:${ID}`);
  });
});

// --- Where it stands --------------------------------------------------------------------

const steps = (view) => view.steps.map((s) => `${s.stage}:${s.status}`);

describe("receiveState", () => {
  it("waits for the seller", () => {
    const view = receiveState(transfer(), null, BUYER);
    expect(view.state).toBe("waiting_seller");
    expect(steps(view)).toEqual(["seller:current", "chain:todo", "confirmed:todo"]);
    expect(view.done).toBe(false);
  });

  it("shows the organizer step only for a flagged transfer", () => {
    const view = receiveState(transfer({ status: "flagged", flagged_at: "2027-05-01T10:05:00Z" }), null, BUYER);
    expect(view.state).toBe("waiting_organizer");
    expect(steps(view)).toEqual(["seller:done", "organizer:current", "chain:todo", "confirmed:todo"]);
  });

  it("is unconfirmed until the transfer transaction has a block", () => {
    const sent = transfer({ status: "completed", txid: TXID });
    const unconfirmed = receiveState(sent, withTx(), BUYER);
    expect(unconfirmed).toMatchObject({ state: "unconfirmed", txid: TXID, blockHeight: null, done: false });
    expect(steps(unconfirmed)).toEqual(["seller:done", "chain:done", "confirmed:current"]);
    expect(receiveState(sent, null, BUYER).state).toBe("unconfirmed"); // ticket not read yet
    const confirmed = receiveState(sent, withTx(812), BUYER);
    expect(confirmed).toMatchObject({ state: "confirmed", blockHeight: 812, done: true });
    expect(steps(confirmed)).toEqual(["seller:done", "chain:done", "confirmed:done"]);
  });

  it("keeps the organizer step done once a flagged transfer is approved", () => {
    const approved = transfer({ status: "completed", txid: TXID, flagged_at: "x", decided_at: "y" });
    expect(steps(receiveState(approved, withTx(9), BUYER))).toEqual([
      "seller:done",
      "organizer:done",
      "chain:done",
      "confirmed:done",
    ]);
  });

  it("marks where a rejected or cancelled transfer stopped", () => {
    const rejected = receiveState(transfer({ status: "rejected", flagged_at: "x" }), null, BUYER);
    expect(rejected).toMatchObject({ state: "rejected", done: true });
    expect(steps(rejected)).toEqual(["seller:done", "organizer:failed", "chain:todo", "confirmed:todo"]);
    const cancelled = receiveState(transfer({ status: "cancelled" }), null, BUYER);
    expect(steps(cancelled)).toEqual(["seller:failed", "chain:todo", "confirmed:todo"]);
  });

  it("never shows another key's transfer as ours", () => {
    const view = receiveState(transfer({ status: "completed", txid: TXID }), withTx(5), OTHER);
    expect(view).toEqual({ state: "not_for_me", steps: [], done: true, txid: null, blockHeight: null });
  });
});

describe("texts and timing", () => {
  it("has a sentence for every state", () => {
    for (const state of ["waiting_seller", "waiting_organizer", "unconfirmed", "confirmed", "rejected", "cancelled", "not_for_me"]) {
      expect(stateText(state)).toMatch(/\.$/);
    }
  });

  it("says which errors are worth retrying", () => {
    expect(receiveErrorText(new NetworkError(new TypeError("offline")))).toMatchObject({ retry: true });
    expect(receiveErrorText(new ApiError(503, null))).toMatchObject({ retry: true });
    expect(receiveErrorText(new ApiError(404, null))).toEqual({
      text: "Bu kodla bir devir bulunamadı. Kodu satıcıdan yeniden isteyin.",
      retry: false,
    });
    expect(receiveErrorText(new Error("?"))).toMatchObject({ retry: false });
  });

  it("checks less often over time and stops when done", () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => nextCheckMs(n, false))).toEqual([5000, 10000, 20000, 40000, 60000, 60000]);
    expect(nextCheckMs(0, true)).toBe(null);
  });
});

describe("followed codes", () => {
  it("are kept per key, valid ids only, at most the last 20", () => {
    const storage = memoryStorage();
    saveFollowed(storage, BUYER, [ID, ID]);
    expect(loadFollowed(storage, BUYER)).toEqual([ID]);
    expect(loadFollowed(storage, OTHER)).toEqual([]);
    storage.setItem(INCOMING_KEY_PREFIX + BUYER, JSON.stringify([ID, "nonsense", 5]));
    expect(loadFollowed(storage, BUYER)).toEqual([ID]);
    const many = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    saveFollowed(storage, BUYER, many);
    expect(loadFollowed(storage, BUYER)).toEqual(many.slice(-MAX_FOLLOWED));
    saveFollowed(storage, BUYER, []);
    expect(storage.getItem(INCOMING_KEY_PREFIX + BUYER)).toBe(null);
  });

  it("survive broken or full storage", () => {
    expect(loadFollowed(memoryStorage({ broken: true }), BUYER)).toEqual([]);
    expect(() => saveFollowed(memoryStorage({ full: true }), BUYER, [ID])).not.toThrow();
    const storage = memoryStorage();
    storage.setItem(INCOMING_KEY_PREFIX + BUYER, "{not json");
    expect(loadFollowed(storage, BUYER)).toEqual([]);
  });
});

// --- On screen --------------------------------------------------------------------------

/** A scheduler the test runs by hand: `run()` fires every pending check once. */
function manualTimers() {
  let queue = [];
  let next = 1;
  return {
    schedule: (fn, ms) => {
      const id = next++;
      queue.push({ id, fn, ms });
      return id;
    },
    cancel: (id) => {
      queue = queue.filter((t) => t.id !== id);
    },
    pending: () => queue.map((t) => t.ms),
    async run() {
      const due = queue;
      queue = [];
      await act(async () => {
        for (const t of due) await t.fn();
      });
    },
  };
}

async function renderReceive({ api, publicKey = BUYER, storage = memoryStorage(), onReceived = vi.fn() } = {}) {
  const timers = manualTimers();
  await act(async () => {
    render(
      <ReceiveTransfer
        api={api}
        publicKey={publicKey}
        storage={storage}
        onReceived={onReceived}
        schedule={timers.schedule}
        cancel={timers.cancel}
      />,
    );
  });
  const follow = async (text) => {
    fireEvent.change(screen.getByLabelText("Devir kodu"), { target: { value: text } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Devri takip et" })));
  };
  return { timers, storage, onReceived, follow };
}

const stepTexts = () =>
  within(screen.getByRole("list", { name: "Devrin aşamaları" }))
    .getAllByRole("listitem")
    .map((li) => li.textContent);

function sellerApi(options = {}) {
  return createMockWalletApi({ tickets: [ticket()], events: [EVENT], ...options });
}

async function sellerSigns(api, request) {
  const signed = signTransferPsbt(request.psbt, { request, ticket: ticket(), privateKey: seller.privateKey });
  return api.submitTransferPsbt(request.id, signed);
}

describe("Bilet al", () => {
  it("follows a transfer from the seller's code to a confirmed ticket", async () => {
    const api = sellerApi();
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    const { timers, storage, onReceived, follow } = await renderReceive({ api });

    await follow(transferShareText(request.id)); // as scanned from the seller's QR
    const card = screen.getByRole("region", { name: `Devir ${request.id.slice(0, 8)}` });
    expect(within(card).getByText("Satıcının devri imzalaması bekleniyor.")).toBeTruthy();
    expect(within(card).getByText(PRICE)).toBeTruthy();
    expect(stepTexts()).toEqual(["…Satıcının imzası (sürüyor)", "Zincire gönderildi (sırada)", "Blokta onaylandı (sırada)"]);
    expect(card.querySelector('[aria-current="step"]').textContent).toContain("Satıcının imzası");
    expect(timers.pending()).toEqual([5000]);
    expect(JSON.parse(storage.getItem(INCOMING_KEY_PREFIX + BUYER))).toEqual([request.id]);

    await sellerSigns(api, request);
    await timers.run();
    expect(within(card).getByText("Devir zincire gönderildi; blokta onaylanması bekleniyor.")).toBeTruthy();
    expect(within(card).getByText(`${request.txid.slice(0, 8)}…${request.txid.slice(-4)}`)).toBeTruthy();
    expect(timers.pending()).toEqual([10000]); // waits longer each time
    expect(onReceived).not.toHaveBeenCalled();

    api.confirm(request.txid, 812);
    await timers.run();
    expect(within(card).getByText("Bilet sizin. Biletleriniz arasında görünür.")).toBeTruthy();
    expect(within(card).getByText("812")).toBeTruthy();
    expect(stepTexts().every((t) => t.endsWith("(tamam)"))).toBe(true);
    expect(onReceived).toHaveBeenCalledTimes(1);
    expect(timers.pending()).toEqual([]); // nothing left to check
    expect(screen.queryByRole("button", { name: "Şimdi yenile" })).toBeNull();
  });

  it("keeps following after a reload, and forgets a removed code", async () => {
    const api = sellerApi();
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 0 });
    const storage = memoryStorage();
    saveFollowed(storage, BUYER, [request.id]);
    await renderReceive({ api, storage });
    const card = screen.getByRole("region", { name: `Devir ${request.id.slice(0, 8)}` });
    expect(within(card).getByText("Hediye")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Takipten çıkar" }));
    expect(screen.queryByRole("region", { name: `Devir ${request.id.slice(0, 8)}` })).toBeNull();
    expect(storage.getItem(INCOMING_KEY_PREFIX + BUYER)).toBe(null);
  });

  it("shows the organizer step for a flagged transfer and a rejection", async () => {
    const api = sellerApi({ flagTransfer: () => [{ code: "rapid_resale", message: "Bilet kısa süre önce el değiştirdi." }] });
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    await sellerSigns(api, request);
    const { timers, follow } = await renderReceive({ api });
    await follow(request.id);
    expect(screen.getByText("Devir organizatör onayında. Onaylanınca zincire gönderilir.")).toBeTruthy();
    expect(screen.getByText("Bilet kısa süre önce el değiştirdi.")).toBeTruthy();
    expect(stepTexts()[1]).toBe("…Organizatör onayı (sürüyor)");
    api.decide(request.id, false);
    await timers.run();
    expect(screen.getByText(/Organizatör bu devri reddetti/)).toBeTruthy();
    expect(stepTexts()[1]).toBe("✕Organizatör onayı (olmadı)");
    expect(timers.pending()).toEqual([]);
  });

  it("an approved flagged transfer goes on to the chain", async () => {
    const api = sellerApi({ flagTransfer: () => [{ code: "bulk_buyer", message: "çok bilet" }] });
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    await sellerSigns(api, request);
    const { timers, follow } = await renderReceive({ api });
    await follow(request.id);
    api.decide(request.id, true);
    await timers.run();
    expect(screen.getByText("Devir zincire gönderildi; blokta onaylanması bekleniyor.")).toBeTruthy();
    expect(stepTexts().slice(0, 3).every((t) => t.endsWith("(tamam)"))).toBe(true);
  });

  it("warns when the transfer is for another key and shows none of its details", async () => {
    const api = sellerApi();
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    const { timers, follow } = await renderReceive({ api, publicKey: OTHER });
    await follow(request.id);
    expect(screen.getByRole("alert").textContent).toContain("Bu devir sizin anahtarınıza değil.");
    expect(screen.queryByText(PRICE)).toBeNull();
    expect(screen.queryByRole("list", { name: "Devrin aşamaları" })).toBeNull();
    expect(timers.pending()).toEqual([]);
  });

  it("refuses text that is not a code, and a code already followed", async () => {
    const api = sellerApi();
    const { follow } = await renderReceive({ api });
    await follow("merhaba");
    expect(screen.getByText(/Bu bir devir kodu değil/)).toBeTruthy();
    expect(screen.getByLabelText("Devir kodu").getAttribute("aria-invalid")).toBe("true");
    await follow(ID);
    await follow(ID);
    expect(screen.getByText("Bu devir zaten takipte.")).toBeTruthy();
  });

  it("an unknown code is an error with nothing to retry", async () => {
    const { timers, follow } = await renderReceive({ api: sellerApi() });
    await follow(ID);
    expect(screen.getByText("Bu kodla bir devir bulunamadı. Kodu satıcıdan yeniden isteyin.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Şimdi dene" })).toBeNull();
    expect(timers.pending()).toEqual([]);
  });

  it("retries by itself and by hand while the server cannot be reached", async () => {
    const real = sellerApi();
    const request = await real.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    let offline = true;
    const api = {
      ...real,
      getTransfer: vi.fn(async (id) => {
        if (offline) throw new NetworkError(new TypeError("offline"));
        return real.getTransfer(id);
      }),
    };
    const { timers, follow } = await renderReceive({ api });
    await follow(request.id);
    expect(screen.getByText(/Sunucuya ulaşılamadı/)).toBeTruthy();
    expect(timers.pending()).toEqual([5000]); // still checking
    offline = false;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Şimdi dene" })));
    expect(screen.getByText("Satıcının devri imzalaması bekleniyor.")).toBeTruthy();
    // A later network error keeps what was shown and says so.
    offline = true;
    await timers.run();
    expect(screen.getByText("Satıcının devri imzalaması bekleniyor.")).toBeTruthy();
    expect(screen.getByText(/Sunucuya ulaşılamadı/)).toBeTruthy();
  });

  it("stops checking when the card goes away", async () => {
    const api = sellerApi();
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 15000 });
    const { timers, follow } = await renderReceive({ api });
    await follow(request.id);
    expect(timers.pending()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Takipten çıkar" }));
    expect(timers.pending()).toEqual([]);
  });
});

describe("the seller's side", () => {
  it("shows the code the buyer follows, as text and QR", async () => {
    const api = sellerApi();
    render(
      <TransferForm
        ticket={{ ...ticket(), event: EVENT }}
        api={api}
        signTransfer={async (request, t) => signTransferPsbt(request.psbt, { request, ticket: t, privateKey: seller.privateKey })}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Alıcının cüzdan anahtarı"), { target: { value: BUYER } });
    fireEvent.change(screen.getByLabelText("Fiyat (TRY)"), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Devir isteği gönder" }));
    expect(await screen.findByText("Bilet devredildi.")).toBeTruthy();
    const [request] = api.transferRequests();
    expect(screen.getByText(request.id)).toBeTruthy();
    expect(screen.getByRole("img", { name: "Devir kodu QR" })).toBeTruthy();
  });
});

describe("the ticket list", () => {
  it("loads again when a transfer is received, not before", async () => {
    const api = { listTickets: vi.fn().mockResolvedValue([]), getEvent: vi.fn() };
    const props = { api, publicKey: BUYER, onCheckIn: vi.fn(), onTransfer: vi.fn() };
    let view;
    await act(async () => {
      view = render(<TicketList {...props} refreshSignal={0} />);
    });
    expect(api.listTickets).toHaveBeenCalledTimes(1);
    await act(async () => view.rerender(<TicketList {...props} refreshSignal={0} />));
    expect(api.listTickets).toHaveBeenCalledTimes(1);
    await act(async () => view.rerender(<TicketList {...props} refreshSignal={1} />));
    expect(api.listTickets).toHaveBeenCalledTimes(2);
  });
});
