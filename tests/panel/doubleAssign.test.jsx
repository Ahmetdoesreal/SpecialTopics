// @vitest-environment jsdom
// PANEL-12: double-assignment guards and validation messages in the assignment forms.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { AssignPanel, ASSIGN_FORM_ERRORS } from "../../apps/organizer-panel/src/assign/AssignPanel.jsx";
import { BULK_FORM_ERRORS } from "../../apps/organizer-panel/src/assign/BulkAssign.jsx";
import {
  DUPLICATE_TEXT,
  duplicateWarnings,
  numbersText,
  ticketsHeldBy,
} from "../../apps/organizer-panel/src/assign/duplicates.js";
import { KEY_ERRORS, keyProblemText } from "../../apps/organizer-panel/src/assign/holderKey.js";
import { parseCsv } from "../../apps/organizer-panel/src/assign/bulkCsv.js";

const K1 = "02" + "11".repeat(32);
const K2 = "03" + "22".repeat(32);
const K3 = "02" + "33".repeat(32);
const MINT = "ab".repeat(32);
const ticket = (n, extra = {}) => ({ id: `${MINT}:${n - 1}`, status: "unassigned", ...extra });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// --- Pure helpers ------------------------------------------------------------------------

describe("keyProblemText", () => {
  it.each([
    [K1, null],
    ["", KEY_ERRORS.empty],
    [`04${"ab".repeat(64)}`, KEY_ERRORS.uncompressed],
    [K1.slice(0, 40), "Anahtar eksik: 40 karakter var, 66 olmalı. Tamamını kopyalayın."],
    [`${K1}ab`, "Anahtar uzun: 68 karakter var, 66 olmalı. Fazladan yapıştırılan kısmı silin."],
    [`${K1.slice(0, 30)} ${K1.slice(30)}`, "Anahtarın içinde boşluk var; anahtarı tek parça olarak yapıştırın."],
    [`${K1.slice(0, 65)}g`, "Anahtarda geçersiz karakter var: “g”. Yalnızca 0-9 ve a-f kullanılır."],
    [`05${"11".repeat(32)}`, "Anahtar 02 veya 03 ile başlamalı. Cüzdandaki bilet anahtarı QR'ını okutun."],
    [`{"pubkey":"${K1}"}`, "Anahtarda geçersiz karakter var: “{”. Yalnızca 0-9 ve a-f kullanılır."],
  ])("%j", (text, expected) => {
    expect(keyProblemText(text)).toBe(expected);
  });
});

describe("duplicates", () => {
  it("lists the tickets a key holds or used, in number order, never free or void ones", () => {
    const tickets = [
      ticket(5, { status: "used", holder_pubkey: K1 }),
      ticket(2, { status: "assigned", holder_pubkey: K1 }),
      ticket(3, { status: "void", holder_pubkey: K1 }),
      ticket(4, { status: "assigned", holder_pubkey: K2 }),
      ticket(1),
    ];
    expect(ticketsHeldBy(tickets, K1).map((t) => t.id)).toEqual([`${MINT}:1`, `${MINT}:4`]);
    expect(ticketsHeldBy(tickets, K3)).toEqual([]);
    expect(ticketsHeldBy(tickets, null)).toEqual([]);
    expect(numbersText([])).toBe("");
    expect(numbersText([ticket(3)])).toBe("#3");
    expect(numbersText([ticket(3), ticket(7), ticket(9)])).toBe("#3, #7 ve #9");
  });

  it("warns on keys repeated among valid rows and keys that already hold a ticket", () => {
    const rows = parseCsv(`${K1}\n${K2}\n${K1}\nbad\n${K3}`);
    expect(duplicateWarnings(rows)).toEqual({ 1: ["key_twice"], 3: ["key_twice"] });
    const holders = new Map([[K3, [ticket(9)]], [K1, [ticket(4)]], [K2, []]]);
    expect(duplicateWarnings(rows, holders)).toEqual({
      1: ["key_twice", "key_has_ticket"],
      3: ["key_twice", "key_has_ticket"],
      5: ["key_has_ticket"],
    });
    // A row with an error is not counted as a repeat.
    const withError = parseCsv(`${K1}\n${K1},0`);
    expect(duplicateWarnings(withError)).toEqual({});
    expect(Object.keys(DUPLICATE_TEXT)).toEqual(["key_twice", "key_has_ticket"]);
  });
});

// --- The forms ---------------------------------------------------------------------------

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

async function renderPanel(api, event) {
  render(<AssignPanel api={api} events={[event]} explorer="" />);
  await act(async () => {});
}

const keyField = () => screen.getByLabelText("Alıcının cüzdan anahtarı");
const paidBox = () => screen.getByLabelText(/Ödemeyi sistem dışında/);
const assignButton = () => screen.getByRole("button", { name: /^Bilet #\d+ ata$/ });
const click = (element) => act(async () => fireEvent.click(element));

describe("single assignment", () => {
  it("shows every missing piece on click instead of a silent disabled button", async () => {
    const { api, event } = await mintedApi();
    const assign = vi.spyOn(api, "assignTicket");
    await renderPanel(api, event);
    expect(assignButton().disabled).toBe(false);
    await click(assignButton());
    expect(assign).not.toHaveBeenCalled();
    expect(keyField().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(KEY_ERRORS.empty)).toBeTruthy();
    expect(paidBox().getAttribute("aria-invalid")).toBe("true");
    const paidError = screen.getByText(ASSIGN_FORM_ERRORS.paid);
    expect(paidBox().getAttribute("aria-describedby")).toBe(paidError.id);

    fireEvent.change(keyField(), { target: { value: K1.slice(0, 60) } });
    expect(screen.getByText("Anahtar eksik: 60 karakter var, 66 olmalı. Tamamını kopyalayın.")).toBeTruthy();
    fireEvent.change(keyField(), { target: { value: K1 } });
    expect(keyField().getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(paidBox());
    expect(screen.queryByText(ASSIGN_FORM_ERRORS.paid)).toBeNull();
    await click(assignButton());
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Bilet #1 atandı.")).toBeTruthy();
    // The next buyer starts with a clean form, no leftover errors.
    expect(screen.queryByText(KEY_ERRORS.empty)).toBeNull();
    expect(paidBox().getAttribute("aria-invalid")).toBeNull();
  });

  it("sends one request for a double click", async () => {
    const { api, event } = await mintedApi();
    let release;
    const real = api.assignTicket.bind(api);
    const assign = vi.spyOn(api, "assignTicket").mockImplementation(async (...args) => {
      await new Promise((r) => (release = r));
      return real(...args);
    });
    await renderPanel(api, event);
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    const button = assignButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Atanıyor…" }));
    expect(assign).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(screen.getByText("Bilet #1 atandı.")).toBeTruthy();
    const assigned = await api.listTickets({ event_id: event.id, status: "assigned" });
    expect(assigned).toHaveLength(1);
  });

  it("asks before giving a second ticket to a key that already holds one", async () => {
    const { api, event } = await mintedApi();
    const [first, second] = await api.listTickets({ event_id: event.id });
    await api.assignTicket(first.id, K1);
    const assign = vi.spyOn(api, "assignTicket");
    await renderPanel(api, event);
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    await click(assignButton());
    expect(assign).not.toHaveBeenCalled();
    const warning = screen.getByText("Bu anahtar bu etkinlikte zaten Bilet #1 sahibi.").closest(".ct-notice");
    expect(warning.getAttribute("role")).toBe("alert");
    const confirm = within(warning).getByLabelText("Evet, 021111…1111 anahtarına Bilet #2 da verilecek.");

    await click(assignButton()); // still not confirmed
    expect(assign).not.toHaveBeenCalled();
    expect(within(warning).getByText(ASSIGN_FORM_ERRORS.second)).toBeTruthy();
    expect(confirm.getAttribute("aria-invalid")).toBe("true");

    fireEvent.click(confirm);
    await click(assignButton());
    expect(assign).toHaveBeenCalledWith(second.id, K1);
    expect(screen.getByText("Bilet #2 atandı.")).toBeTruthy();
    expect(screen.queryByText(/zaten Bilet/)).toBeNull();
  });

  it("forgets the confirmation when the key changes", async () => {
    const { api, event } = await mintedApi();
    const [first] = await api.listTickets({ event_id: event.id });
    await api.assignTicket(first.id, K1);
    await renderPanel(api, event);
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    await click(assignButton());
    fireEvent.click(screen.getByLabelText(/^Evet, 021111…1111/));
    // A different, fresh key: no warning, assigned straight away.
    fireEvent.change(keyField(), { target: { value: K2 } });
    expect(screen.queryByText(/zaten Bilet/)).toBeNull();
    await click(assignButton());
    expect(screen.getByText("Bilet #2 atandı.")).toBeTruthy();
    // Back to the first key: the earlier confirmation does not carry over.
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    const assign = vi.spyOn(api, "assignTicket");
    await click(assignButton());
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/^Evet, 021111…1111/).checked).toBe(false);
  });

  it("asks too when the check itself fails, and says so", async () => {
    const { api, event } = await mintedApi();
    const real = api.listTickets.bind(api);
    vi.spyOn(api, "listTickets").mockImplementation(async (params) => {
      if (params.holder_pubkey) throw new ApiError({ status: 0, code: "network", title: "offline" });
      return real(params);
    });
    const assign = vi.spyOn(api, "assignTicket");
    await renderPanel(api, event);
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    await click(assignButton());
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByText("Bu anahtarın başka bileti olup olmadığı kontrol edilemedi.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/^Evet, 021111…1111/));
    await click(assignButton());
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("still reports a ticket taken by someone else in the meantime", async () => {
    const { api, event } = await mintedApi(2);
    await renderPanel(api, event);
    const [first] = await api.listTickets({ event_id: event.id });
    await api.assignTicket(first.id, K3); // another organizer, another device
    fireEvent.change(keyField(), { target: { value: K1 } });
    fireEvent.click(paidBox());
    await click(assignButton());
    expect(screen.getByText("Bilet atanamadı.")).toBeTruthy();
    expect(screen.getByText(/az önce başka birine atandı/)).toBeTruthy();
    const held = await api.listTickets({ event_id: event.id, holder_pubkey: K3 });
    expect(held.map((t) => t.id)).toEqual([first.id]); // the other organizer's assignment stands
    expect(await api.listTickets({ event_id: event.id, holder_pubkey: K1 })).toEqual([]);
  });
});

describe("bulk assignment", () => {
  const csv = () => screen.getByLabelText("CSV (holder_pubkey,ticket)");
  const planStates = () =>
    within(screen.getByRole("table", { name: "Toplu atama planı" }))
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.dataset.state);

  it("marks repeated keys and keys with a ticket, and sends nothing until confirmed", async () => {
    const { api, event } = await mintedApi(6);
    const [first] = await api.listTickets({ event_id: event.id });
    await api.assignTicket(first.id, K3);
    const assign = vi.spyOn(api, "assignTicket");
    await renderPanel(api, event);
    fireEvent.change(csv(), { target: { value: `${K1}\n${K2}\n${K1}\n${K3}` } });
    await act(async () => {});
    expect(planStates()).toEqual(["warning", "ready", "warning", "warning"]);
    expect(screen.getAllByText(`Hazır. Uyarı: ${DUPLICATE_TEXT.key_twice}`)).toHaveLength(2);
    expect(screen.getByText(`Hazır. Uyarı: ${DUPLICATE_TEXT.key_has_ticket}`)).toBeTruthy();
    expect(screen.getByText("3 satırda aynı alıcıya birden çok bilet gidiyor.")).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Listedeki her alıcının ödemesini/));
    await click(screen.getByRole("button", { name: "4 bileti ata" }));
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByText(BULK_FORM_ERRORS.duplicates)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Uyarılı 3 satırı da atamak istiyorum."));
    await click(screen.getByRole("button", { name: "4 bileti ata" }));
    expect(assign).toHaveBeenCalledTimes(4);
    expect(planStates()).toEqual(["done", "done", "done", "done"]);
    // Done rows carry no warning, and nothing is left to send.
    expect(screen.queryByText(/aynı alıcıya birden çok bilet gidiyor/)).toBeNull();
    const held = await api.listTickets({ event_id: event.id, holder_pubkey: K1 });
    expect(held).toHaveLength(2);
  });

  it("clears the confirmation when the file changes", async () => {
    const { api, event } = await mintedApi(6);
    await renderPanel(api, event);
    fireEvent.change(csv(), { target: { value: `${K1}\n${K1}` } });
    await act(async () => {});
    fireEvent.click(screen.getByLabelText("Uyarılı 2 satırı da atamak istiyorum."));
    fireEvent.change(csv(), { target: { value: `${K2}\n${K2}\n${K1}` } });
    await act(async () => {});
    expect(screen.getByLabelText("Uyarılı 2 satırı da atamak istiyorum.").checked).toBe(false);
  });

  it("without warnings needs only the payment confirmation", async () => {
    const { api, event } = await mintedApi(4);
    await renderPanel(api, event);
    fireEvent.change(csv(), { target: { value: `${K1}\n${K2}` } });
    await act(async () => {});
    expect(planStates()).toEqual(["ready", "ready"]);
    expect(screen.queryByText(/birden çok bilet gidiyor/)).toBeNull();
    await click(screen.getByRole("button", { name: "2 bileti ata" }));
    expect(screen.getByText(BULK_FORM_ERRORS.paid)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Listedeki her alıcının ödemesini/));
    await click(screen.getByRole("button", { name: "2 bileti ata" }));
    expect(planStates()).toEqual(["done", "done"]);
  });

  it("says when existing holders could not be checked", async () => {
    const { api, event } = await mintedApi(4);
    const real = api.listTickets.bind(api);
    vi.spyOn(api, "listTickets").mockImplementation(async (params) => {
      if (!params.status) throw new ApiError({ status: 0, code: "network", title: "offline" });
      return real(params);
    });
    await renderPanel(api, event);
    fireEvent.change(csv(), { target: { value: `${K1}\n${K1}` } });
    await act(async () => {});
    expect(screen.getByText(/yalnızca dosyadaki tekrarlar gösteriliyor/)).toBeTruthy();
    expect(planStates()).toEqual(["warning", "warning"]);
  });
});
