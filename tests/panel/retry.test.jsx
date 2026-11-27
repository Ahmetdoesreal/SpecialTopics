// @vitest-environment jsdom
// PANEL-06: error recovery and retries in the organizer panel.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpApi } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import {
  MAX_RETRY_AFTER_MS,
  isTransient,
  outcomeUnknown,
  parseRetryAfter,
  retryAfterMs,
  withRetry,
} from "../../apps/organizer-panel/src/api/retry.js";
import { AssignPanel } from "../../apps/organizer-panel/src/assign/AssignPanel.jsx";
import { EventList } from "../../apps/organizer-panel/src/events/EventList.jsx";
import { RetryNotice } from "../../apps/organizer-panel/src/layout/RetryNotice.jsx";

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

const problem = (status, code, extra = {}) => new ApiError({ type: `/problems/${code}`, title: code, status, code, ...extra });
const UNKNOWN = () => problem(503, "chain_outcome_unknown", { detail: "no answer", retry_after_ms: 3000 });
const OFFLINE = () => problem(0, "network_error", { detail: "Failed to fetch" });
const STORE_DOWN = () => problem(503, "store_unavailable", { retry_after_ms: 2000 });

afterEach(() => {
  globalThis.localStorage?.clear();
  cleanup();
  vi.useRealTimers();
});

// --- retry.js --------------------------------------------------------------------------

describe("which failures are worth trying again", () => {
  it.each([
    [OFFLINE(), true],
    [problem(502, "http_502"), true],
    [STORE_DOWN(), true],
    [UNKNOWN(), true],
    [problem(504, "http_504"), true],
    [problem(409, "ticket_not_unassigned"), false],
    [problem(422, "validation_failed"), false],
    [problem(401, "unauthorized"), false],
    [problem(500, "internal_error"), false],
    [problem(0, "too_many_pages"), false],
    [null, false],
  ])("%#", (error, expected) => {
    expect(isTransient(error)).toBe(expected);
  });

  it("knows an assignment whose outcome is unknown", () => {
    expect(outcomeUnknown(UNKNOWN())).toBe(true);
    expect(outcomeUnknown(STORE_DOWN())).toBe(false);
    expect(retryAfterMs(UNKNOWN())).toBe(3000);
    expect(retryAfterMs(OFFLINE())).toBe(null);
  });

  it("reads Retry-After as seconds or a date, and caps it", () => {
    const now = () => Date.parse("2027-05-01T10:00:00Z");
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(" 0 ")).toBe(0);
    expect(parseRetryAfter("Sat, 01 May 2027 10:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfter("Sat, 01 May 2027 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("86400")).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("soon")).toBe(null);
    expect(parseRetryAfter("-3")).toBe(null);
    expect(parseRetryAfter(null)).toBe(null);
  });

  it("repeats a transient failure with growing waits, or the wait the server asked for", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const operation = vi
      .fn()
      .mockRejectedValueOnce(OFFLINE())
      .mockRejectedValueOnce(STORE_DOWN())
      .mockResolvedValue("ok");
    await expect(withRetry(operation, { attempts: 3, baseMs: 100, sleep })).resolves.toBe("ok");
    expect(sleep.mock.calls).toEqual([[100], [2000]]);
  });

  it("gives up after its attempts, and at once on a failure that will not pass", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const offline = vi.fn().mockRejectedValue(OFFLINE());
    await expect(withRetry(offline, { attempts: 3, sleep })).rejects.toMatchObject({ status: 0 });
    expect(offline).toHaveBeenCalledTimes(3);
    const conflict = vi.fn().mockRejectedValue(problem(409, "ticket_used"));
    await expect(withRetry(conflict, { attempts: 3, sleep })).rejects.toMatchObject({ status: 409 });
    expect(conflict).toHaveBeenCalledTimes(1);
  });
});

// --- The HTTP client ---------------------------------------------------------------------

function answers(...responses) {
  const fetch = vi.fn();
  for (const respond of responses) fetch.mockImplementationOnce(async () => respond());
  return fetch;
}

const problemResponse = (status, code, headers = {}) => () =>
  new Response(JSON.stringify({ type: "/x", title: code, status, code }), {
    status,
    headers: { "Content-Type": "application/problem+json", ...headers },
  });

describe("createHttpApi retries", () => {
  it("repeats a read after a passing outage, waiting as long as Retry-After says", async () => {
    const fetch = answers(problemResponse(503, "store_unavailable", { "Retry-After": "2" }), () =>
      Response.json([]),
    );
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(createHttpApi({ fetch, retry: { sleep } }).listEvents()).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("repeats a read that got no answer at all", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(Response.json([]));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await createHttpApi({ fetch, retry: { sleep, baseMs: 50 } }).listTickets();
    expect(sleep).toHaveBeenCalledWith(50);
  });

  it("never repeats a write by itself, and keeps the wait for the caller", async () => {
    const fetch = answers(problemResponse(503, "chain_outcome_unknown", { "Retry-After": "5" }));
    const sleep = vi.fn();
    const error = await createHttpApi({ fetch, retry: { sleep } })
      .assignTicket(`${"ab".repeat(32)}:0`, KEY)
      .catch((e) => e);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(error.problem.code).toBe("chain_outcome_unknown");
    expect(retryAfterMs(error)).toBe(5000);
  });

  it("does not repeat a refusal", async () => {
    const fetch = answers(problemResponse(404, "not_found"));
    await createHttpApi({ fetch, retry: { sleep: vi.fn() } })
      .getEvent("yok")
      .catch(() => null);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// --- RetryNotice -----------------------------------------------------------------------

describe("RetryNotice", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));

  it("counts down outside the alert and then tries by itself", async () => {
    const onRetry = vi.fn();
    render(
      <RetryNotice title="Olmadı." onRetry={onRetry} autoRetryMs={2000}>
        Neden.
      </RetryNotice>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("2 sn sonra kendiliğinden yeniden denenecek.");
    expect(screen.getByRole("button", { name: "Şimdi dene (2 sn)" })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByRole("button", { name: "Şimdi dene (1 sn)" })).toBeTruthy();
    expect(alert.textContent).not.toContain("1 sn"); // the alert is not re-read every second
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("can be told not to wait, or to try now", async () => {
    const onRetry = vi.fn();
    render(<RetryNotice title="Olmadı." onRetry={onRetry} autoRetryMs={3000} />);
    fireEvent.click(screen.getByRole("button", { name: "Bekleme" }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("disables the button while a try is running", () => {
    render(<RetryNotice title="Olmadı." onRetry={() => {}} busy />);
    expect(screen.getByRole("button", { name: "Deneniyor…" }).disabled).toBe(true);
  });
});

// --- The assignment panel --------------------------------------------------------------

async function mintedApi() {
  const api = createMockApi({ mintStepMs: 10, now: () => NOW });
  const created = await api.createEvent(INPUT);
  await api.mintEvent(created.id);
  await vi.advanceTimersByTimeAsync(30);
  return { api, event: await api.getEvent(created.id) };
}

/** The mock API with `failures` thrown, one per call, before `method` works. */
function failing(api, method, ...failures) {
  const real = api[method];
  const spy = vi.fn(async (...args) => {
    if (failures.length) throw failures.shift();
    return real(...args);
  });
  return { ...api, [method]: spy };
}

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const keyField = () => screen.getByLabelText("Alıcının cüzdan anahtarı");

async function fillAndAssign(key = KEY) {
  fireEvent.change(keyField(), { target: { value: key } });
  const paid = screen.getByLabelText(/Ödemeyi sistem dışında/);
  if (!paid.checked) fireEvent.click(paid);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Bilet #\d+ ata$/ })));
  await settle();
}

describe("AssignPanel recovery", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] }));

  it("repeats an assignment whose outcome is unknown after the wait the API asked for", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", UNKNOWN());
    const onAssigned = vi.fn();
    render(<AssignPanel api={api} events={[setup.event]} onAssigned={onAssigned} />);
    await settle();
    await fillAndAssign();

    const alert = screen.getAllByRole("alert").find((a) => a.textContent.includes("sonucu bilinmiyor"));
    expect(alert.textContent).toContain("Bilet #1: atamanın sonucu bilinmiyor.");
    expect(alert.textContent).toContain("bilet iki kez atanmaz");
    expect(alert.textContent).toContain("3 sn sonra kendiliğinden yeniden denenecek.");
    expect(onAssigned).not.toHaveBeenCalled();

    for (const left of [3, 2, 1]) {
      expect(screen.getByRole("button", { name: `Şimdi dene (${left} sn)` })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(1000));
    }
    await settle();
    expect(api.assignTicket).toHaveBeenCalledTimes(2);
    expect(api.assignTicket.mock.calls[1]).toEqual(api.assignTicket.mock.calls[0]);
    expect(onAssigned).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Bilet #1 atandı.")).toBeTruthy();
    expect(screen.queryByText(/sonucu bilinmiyor/)).toBeNull();
  });

  it("sends the same ticket and key again even if the form changed meanwhile", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", OFFLINE());
    render(<AssignPanel api={api} events={[setup.event]} />);
    await settle();
    await fillAndAssign(KEY);
    expect(screen.getByText("Bilet #1 atanamadı.")).toBeTruthy();
    expect(screen.getByText(/Sunucuya ulaşılamadı/)).toBeTruthy();

    fireEvent.change(keyField(), { target: { value: OTHER_KEY } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Aynı atamayı yinele" })));
    await settle();
    expect(api.assignTicket).toHaveBeenLastCalledWith(`${setup.event.mint_txid}:0`, KEY);
    expect(screen.getByText("Bilet #1 atandı.")).toBeTruthy();
  });

  it("does not offer a retry for a refusal", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", problem(409, "ticket_not_unassigned"));
    render(<AssignPanel api={api} events={[setup.event]} />);
    await settle();
    await fillAndAssign();
    expect(screen.getByText("Bilet atanamadı.")).toBeTruthy();
    expect(screen.getByText(/az önce başka birine atandı/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Aynı atamayı yinele" })).toBeNull();
  });

  it("explains a pending assignment to another key", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", problem(409, "assignment_pending"));
    render(<AssignPanel api={api} events={[setup.event]} />);
    await settle();
    await fillAndAssign();
    expect(screen.getByText(/sonucu beklenen bir atama var/)).toBeTruthy();
  });

  it("keeps an unfinished retry for one ticket while another is assigned", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", OFFLINE());
    render(<AssignPanel api={api} events={[setup.event]} />);
    await settle();
    await fillAndAssign(KEY); // ticket #1 fails
    fireEvent.change(screen.getByLabelText("Bilet"), { target: { value: `${setup.event.mint_txid}:1` } });
    await fillAndAssign(OTHER_KEY); // ticket #2 works
    expect(screen.getByText("Bilet #2 atandı.")).toBeTruthy();
    expect(screen.getByText("Bilet #1 atanamadı.")).toBeTruthy();
  });

  it("offers to load the ticket list again", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "listTickets", STORE_DOWN());
    render(<AssignPanel api={api} events={[setup.event]} />);
    await settle();
    expect(screen.getByText("Biletler alınamadı.")).toBeTruthy();
    expect(screen.getByText(/Veri deposu şu an yanıt vermiyor/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    await settle();
    expect(screen.queryByText("Biletler alınamadı.")).toBeNull();
    expect(screen.getByText("3 bilet atanmayı bekliyor")).toBeTruthy();
  });
});

// --- Bulk assignment -------------------------------------------------------------------

describe("BulkAssign recovery", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] }));

  const K2 = "03" + "22".repeat(32);
  const K3 = "02" + "33".repeat(32);

  async function bulk(api, event) {
    render(<AssignPanel api={api} events={[event]} />);
    await settle();
    fireEvent.change(screen.getByLabelText("CSV (holder_pubkey,ticket)"), {
      target: { value: `${KEY}\n${K2}\n${K3}` },
    });
    fireEvent.click(screen.getByLabelText(/Listedeki her alıcının ödemesini/));
  }

  const rowStates = () =>
    [...within(screen.getByRole("table", { name: "Toplu atama planı" })).getAllByRole("row")]
      .slice(1)
      .map((row) => row.dataset.state);

  it("marks a row whose outcome is unknown, goes on, and finishes it on the retry", async () => {
    const setup = await mintedApi();
    const api = failing(setup.api, "assignTicket", UNKNOWN());
    await bulk(api, setup.event);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "3 bileti ata" })));
    await settle();
    expect(rowStates()).toEqual(["unknown", "done", "done"]);
    expect(screen.getByText(/Sonuç bilinmiyor; yeniden deneyin/)).toBeTruthy();

    // Ticket #1 is still free, but no other row may take it while its outcome is unknown.
    const plannedTickets = [...within(screen.getByRole("table", { name: "Toplu atama planı" })).getAllByRole("row")]
      .slice(1)
      .map((row) => row.cells[2].textContent);
    expect(plannedTickets).toEqual(["#1", "#2", "#3"]);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kalan 1 satırı yeniden dene" })));
    await settle();
    const first = api.assignTicket.mock.calls[0];
    expect(api.assignTicket.mock.calls.at(-1)).toEqual(first); // same ticket, same key
    expect(api.assignTicket).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Atanacak bilet kalmadı.")).toBeTruthy(); // every ticket assigned
  });

  it("stops when the store is down, then resumes where it stopped", async () => {
    const setup = await mintedApi();
    const real = setup.api.assignTicket;
    let calls = 0;
    const api = {
      ...setup.api,
      assignTicket: vi.fn(async (...args) => {
        calls += 1;
        if (calls === 2) throw STORE_DOWN();
        return real(...args);
      }),
    };
    await bulk(api, setup.event);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "3 bileti ata" })));
    await settle();
    expect(screen.getByText("Toplu atama durdu.")).toBeTruthy();
    expect(rowStates()).toEqual(["done", "failed", "ready"]);
    expect(api.assignTicket).toHaveBeenCalledTimes(2);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kalan 2 satırı yeniden dene" })));
    await settle();
    expect(api.assignTicket).toHaveBeenCalledTimes(4);
    expect(api.assignTicket.mock.calls.slice(2).map(([, key]) => key)).toEqual([K2, K3]);
    expect(screen.getByText("Atanacak bilet kalmadı.")).toBeTruthy();
  });
});

// --- The event list --------------------------------------------------------------------

describe("EventList recovery", () => {
  it("offers to load the events again", () => {
    const refresh = vi.fn();
    render(<EventList status="error" events={[]} error={OFFLINE()} refresh={refresh} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Etkinlikler alınamadı.");
    expect(alert.textContent).toContain("Sunucuya ulaşılamadı");
    fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
