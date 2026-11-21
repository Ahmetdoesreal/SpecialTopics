// @vitest-environment jsdom
// PANEL-10: assign a minted ticket to the buyer's wallet key (QR or paste).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { AssignPanel } from "../../apps/organizer-panel/src/assign/AssignPanel.jsx";
import {
  KEY_ERRORS,
  parseHolderKey,
  shortKey,
  ticketNumber,
} from "../../apps/organizer-panel/src/assign/holderKey.js";
import { assertValid, validateProblem, validateTicket } from "./contract.js";

const KEY = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const OTHER_KEY = "03f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const NOW = Date.parse("2027-05-01T10:00:00Z");
const INPUT = {
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 3,
  price: 25000,
  currency: "TRY",
  resale_cap: 20000,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  globalThis.localStorage?.clear(); // PANEL-11: the assignment log lives there
  cleanup();
  vi.useRealTimers();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

async function mintedApi(input = INPUT, options = {}) {
  const api = createMockApi({ mintStepMs: 10, now: () => NOW, ...options });
  const created = await api.createEvent(input);
  await api.mintEvent(created.id);
  await vi.advanceTimersByTimeAsync(30);
  return { api, event: await api.getEvent(created.id) };
}

// --- Key parsing -------------------------------------------------------------------

describe("parseHolderKey", () => {
  it.each([
    [KEY, { ok: true, key: KEY }],
    [`  ${KEY.toUpperCase()}\n`, { ok: true, key: KEY }],
    ["", { ok: false, error: "empty" }],
    ["   ", { ok: false, error: "empty" }],
    [undefined, { ok: false, error: "empty" }],
    [`04${"ab".repeat(64)}`, { ok: false, error: "uncompressed" }],
    [`04${"ab".repeat(32)}`, { ok: false, error: "invalid" }],
    [KEY.slice(0, -1), { ok: false, error: "invalid" }],
    [`${KEY}00`, { ok: false, error: "invalid" }],
    [JSON.stringify({ pubkey: KEY }), { ok: false, error: "invalid" }],
  ])("%j", (text, expected) => {
    expect(parseHolderKey(text)).toEqual(expected);
  });

  it("formats keys and ticket numbers for people", () => {
    expect(shortKey(KEY)).toBe("02c604…9ee5");
    expect(ticketNumber({ id: `${"ab".repeat(32)}:0` })).toBe(1);
    expect(ticketNumber({ id: `${"ab".repeat(32)}:299` })).toBe(300);
  });
});

// --- Mock API against the contract ---------------------------------------------------

describe("mock ticket endpoints", () => {
  it("issues one unassigned ticket per mint output once the mint confirms", async () => {
    const { api, event } = await mintedApi();
    const tickets = await api.listTickets({ event_id: event.id });
    expect(tickets.map((t) => t.id)).toEqual([0, 1, 2].map((v) => `${event.mint_txid}:${v}`));
    for (const ticket of tickets) {
      assertValid(validateTicket, ticket);
      expect(ticket).toMatchObject({ status: "unassigned", holder_pubkey: null, transfer_count: 0 });
    }
    expect(await api.listTickets({ event_id: "other" })).toEqual([]);
  });

  it("assigns: new holder output, lock height after the event ends", async () => {
    const { api, event } = await mintedApi();
    const [first] = await api.listTickets({ event_id: event.id });
    const assigned = await api.assignTicket(first.id, KEY);
    assertValid(validateTicket, assigned);
    expect(assigned.id).toBe(first.id); // the id stays the mint outpoint
    expect(assigned.outpoint).not.toBe(first.outpoint);
    expect(assigned).toMatchObject({ status: "assigned", holder_pubkey: KEY });
    // 13 days 10 hours to the end = 1932 blocks, plus the 288-block margin.
    expect(assigned.lock_height).toBe(200_000 + 1932 + 288);
    const left = await api.listTickets({ event_id: event.id, status: "unassigned" });
    expect(left).toHaveLength(2);
  });

  it("answers with contract problems", async () => {
    const { api, event } = await mintedApi();
    const [first] = await api.listTickets({ event_id: event.id });
    const failure = (promise) => promise.then(() => null, (error) => error);

    const missing = await failure(api.assignTicket(`${"ff".repeat(32)}:0`, KEY));
    expect(missing).toBeInstanceOf(ApiError);
    expect(missing.status).toBe(404);

    const badKey = await failure(api.assignTicket(first.id, KEY.toUpperCase()));
    expect(badKey.status).toBe(422);
    expect(badKey.problem.errors).toEqual([expect.objectContaining({ field: "/holder_pubkey", code: "invalid_pubkey" })]);

    await api.assignTicket(first.id, KEY);
    const again = await failure(api.assignTicket(first.id, OTHER_KEY));
    expect(again.status).toBe(409);
    expect(again.problem.code).toBe("ticket_not_unassigned");

    const badStatus = await failure(api.listTickets({ status: "sold" }));
    expect(badStatus.status).toBe(422);
    for (const error of [missing, badKey, again, badStatus]) assertValid(validateProblem, error.problem);
  });
});

// --- Assign panel ------------------------------------------------------------------

function cameraSetup({ getUserMedia } = {}) {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  let frame = null;
  const cameraProps = {
    mediaDevices: { getUserMedia: getUserMedia ?? vi.fn().mockResolvedValue(stream) },
    secureContext: true,
    // The "frame" is the decoded text itself: QR decoding is covered by the ui tests.
    scannerProps: { capture: () => frame, decode: (text) => text, intervalMs: 100 },
  };
  return { cameraProps, track, show: (text) => (frame = text) };
}

async function mount({ api, event, ...props }) {
  const onAssigned = vi.fn();
  const utils = render(
    <AssignPanel api={api} events={[event]} onAssigned={onAssigned} {...props} />,
  );
  await settle();
  return { ...utils, onAssigned };
}

const keyField = () => screen.getByLabelText("Alıcının cüzdan anahtarı");
const paidBox = () => screen.getByLabelText(/Ödemeyi sistem dışında/);
const assignButton = () => screen.getByRole("button", { name: /^Bilet #\d+ ata$/ });
const ticketOptions = () =>
  [...screen.getByLabelText("Bilet").querySelectorAll("option")].map((o) => o.textContent);

describe("AssignPanel", () => {
  let play;
  beforeEach(() => {
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });
  afterEach(() => play.mockRestore());

  it("asks for a minted event first", async () => {
    const api = createMockApi();
    render(<AssignPanel api={api} events={[{ ...INPUT, id: "x", status: "draft" }]} />);
    expect(screen.getByText(/önce bir etkinliğin mint işlemini tamamlayın/)).toBeTruthy();
  });

  it("assigns the selected ticket to a pasted key once payment is confirmed", async () => {
    const setup = await mintedApi();
    const { onAssigned } = await mount(setup);
    expect(ticketOptions()).toEqual(["Bilet #1", "Bilet #2", "Bilet #3"]);
    expect(screen.getByText("3 bilet atanmayı bekliyor")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Bilet"), {
      target: { value: `${setup.event.mint_txid}:1` },
    });
    expect(assignButton().textContent).toBe("Bilet #2 ata");
    expect(assignButton().disabled).toBe(true);

    fireEvent.change(keyField(), { target: { value: ` ${KEY.toUpperCase()} ` } });
    expect(assignButton().disabled).toBe(true); // payment not confirmed yet
    fireEvent.click(paidBox());
    expect(assignButton().disabled).toBe(false);

    await act(async () => fireEvent.click(assignButton()));
    await settle();
    expect(screen.getByText("Bilet #2 atandı.")).toBeTruthy();
    expect(screen.getByText(/Alıcı anahtarı 02c604…9ee5/)).toBeTruthy();
    expect(onAssigned).toHaveBeenCalledWith(expect.objectContaining({ holder_pubkey: KEY }));
    const stored = await setup.api.listTickets({ event_id: setup.event.id, status: "assigned" });
    expect(stored.map((t) => t.id)).toEqual([`${setup.event.mint_txid}:1`]);
    // PANEL-05: the assignment transaction, linked to the signet explorer.
    const moveTxid = stored[0].outpoint.split(":")[0];
    expect(screen.getByRole("link", { name: /^Atama işlemi / }).getAttribute("href")).toBe(
      `https://mempool.space/signet/tx/${moveTxid}`,
    );
    // The form is ready for the next buyer.
    expect(ticketOptions()).toEqual(["Bilet #1", "Bilet #3"]);
    expect(keyField().value).toBe("");
    expect(paidBox().checked).toBe(false);
  });

  it("explains a bad key after the field is left", async () => {
    await mount(await mintedApi());
    fireEvent.change(keyField(), { target: { value: `04${"ab".repeat(64)}` } });
    expect(screen.queryByText(KEY_ERRORS.uncompressed)).toBeNull();
    fireEvent.blur(keyField());
    expect(screen.getByText(KEY_ERRORS.uncompressed)).toBeTruthy();
    expect(keyField().getAttribute("aria-invalid")).toBe("true");
  });

  it("shows why the server refused, and reloads the list", async () => {
    const setup = await mintedApi();
    await mount(setup);
    // Someone else assigns ticket #1 at the same time.
    await setup.api.assignTicket(`${setup.event.mint_txid}:0`, OTHER_KEY);
    fireEvent.change(keyField(), { target: { value: KEY } });
    fireEvent.click(paidBox());
    await act(async () => fireEvent.click(assignButton()));
    await settle();
    expect(screen.getByText("Bilet atanamadı.")).toBeTruthy();
    expect(screen.getByText(/az önce başka birine atandı/)).toBeTruthy();
    expect(ticketOptions()).toEqual(["Bilet #2", "Bilet #3"]);
    expect(keyField().value).toBe(KEY); // kept for the retry
  });

  it("maps a chain failure to a plain message", async () => {
    const setup = await mintedApi();
    const api = {
      ...setup.api,
      assignTicket: vi.fn().mockRejectedValue(
        new ApiError({ type: "/problems/chain", title: "Chain", status: 502, code: "chain_error", detail: "rpc" }),
      ),
    };
    await mount({ ...setup, api });
    fireEvent.change(keyField(), { target: { value: KEY } });
    fireEvent.click(paidBox());
    await act(async () => fireEvent.click(assignButton()));
    expect(screen.getByText(/zincire gönderilemedi/)).toBeTruthy();
  });

  it("says when every ticket is assigned", async () => {
    const setup = await mintedApi({ ...INPUT, capacity: 1 });
    await setup.api.assignTicket(`${setup.event.mint_txid}:0`, KEY);
    await mount(setup);
    expect(screen.getByText("Atanacak bilet kalmadı.")).toBeTruthy();
    expect(screen.queryByLabelText("Alıcının cüzdan anahtarı")).toBeNull();
  });

  it("scans the key QR from the buyer's wallet", async () => {
    const setup = await mintedApi();
    const { cameraProps, track, show } = cameraSetup();
    await mount({ ...setup, cameraProps });
    expect(cameraProps.mediaDevices.getUserMedia).not.toHaveBeenCalled(); // only on request
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "QR okut" })));
    expect(screen.getByLabelText("Alıcı anahtarı QR tarayıcı")).toBeTruthy();

    show(JSON.stringify({ type: "gate-challenge" }));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.getByText(KEY_ERRORS.invalid)).toBeTruthy();
    expect(keyField().value).toBe("");

    show(KEY.toUpperCase());
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(keyField().value).toBe(KEY);
    expect(track.stop).toHaveBeenCalled();
    expect(screen.queryByLabelText("Alıcı anahtarı QR tarayıcı")).toBeNull();
  });

  it("falls back to pasting when the camera is refused", async () => {
    const denied = Object.assign(new Error("no"), { name: "NotAllowedError" });
    const { cameraProps } = cameraSetup({ getUserMedia: vi.fn().mockRejectedValue(denied) });
    await mount({ ...(await mintedApi()), cameraProps });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "QR okut" })));
    const notice = screen.getByText("Kamera kullanılamıyor.").closest(".ct-notice");
    expect(within(notice).getByText(/izni verilmedi.*elle yapıştırabilirsiniz/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Taramayı kapat" }));
    expect(screen.getByRole("button", { name: "QR okut" })).toBeTruthy();
  });
});

describe("App", () => {
  it("has the assignment card next to minting", async () => {
    render(<App api={createMockApi()} pollMs={50} />);
    await settle();
    expect(screen.getByRole("region", { name: "Bilet atama" })).toBeTruthy();
  });
});
