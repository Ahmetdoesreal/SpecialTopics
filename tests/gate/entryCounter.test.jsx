// @vitest-environment jsdom
// GATE-11: the check-in screen counts entries and lists the last verdicts.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { NetworkError } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { REASON_TEXT } from "../../apps/gate-scanner/src/checkin/parseResponse.js";
import { EntryCounter, VISIBLE_ENTRIES } from "../../apps/gate-scanner/src/entries/EntryCounter.jsx";
import { emptyLog, entryKey, recordEntry } from "../../apps/gate-scanner/src/entries/entryLog.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };
const KEY = entryKey(SETTINGS.eventId, SETTINGS.gateId);

function toImageData(matrix, scale = 4, margin = 4) {
  const size = (matrix.length + 2 * margin) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  matrix.forEach((cells, row) =>
    cells.forEach((dark, col) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const i = (((row + margin) * scale + dy) * size + (col + margin) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }),
  );
  return { data, width: size, height: size };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
    map,
  };
}

const ACCEPTED = { result: "accepted", ticket_id: RESPONSE.ticket_id, first_checkin_at: "2027-05-14T18:00:05Z" };
const USED = {
  result: "rejected",
  ticket_id: RESPONSE.ticket_id,
  reason: "already_used",
  first_checkin_at: "2027-05-14T18:00:05Z",
};

describe("check-in screen counter", () => {
  let play;
  let clock;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 5) * 1000;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  async function renderApp(verify, storage = memoryStorage({ "campus-tickets-gate-settings": JSON.stringify(SETTINGS) })) {
    const api = { createChallenge: vi.fn().mockResolvedValue(CHALLENGE), verify };
    let frame = null;
    const stream = { getTracks: () => [{ stop: vi.fn(), onended: null }] };
    render(
      <App
        api={api}
        storage={storage}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 10_000 }}
        holdMs={{ accepted: 50, rejected: 50, local: 50, error: 50, auth: 50 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    return {
      storage,
      async scan(text) {
        frame = toImageData(qrMatrix(text));
        await act(() => vi.advanceTimersByTimeAsync(100));
        frame = null;
        await act(() => vi.advanceTimersByTimeAsync(200)); // result closes, filter forgets the screen
      },
    };
  }

  const count = () => screen.getByTestId("entry-count").textContent;

  it("starts at zero", async () => {
    await renderApp(vi.fn());
    expect(count()).toBe("0");
    expect(screen.getByText("Henüz giriş yok.")).toBeTruthy();
  });

  it("counts an accepted entry and lists it with its ticket", async () => {
    const { scan, storage } = await renderApp(vi.fn().mockResolvedValue(ACCEPTED));
    await scan(JSON.stringify(RESPONSE));
    expect(count()).toBe("1");
    const list = screen.getByRole("list", { name: "Son girişler" });
    const [item] = within(list).getAllByRole("listitem");
    expect(item.dataset.result).toBe("accepted");
    expect(item.textContent).toContain(RESPONSE.ticket_id.slice(0, 8));
    expect(item.textContent).toContain("Girdi");
    expect(JSON.parse(storage.map.get(KEY)).accepted).toBe(1);
  });

  it("lists a refusal with its reason, newest first, without counting it as an entry", async () => {
    const verify = vi.fn().mockResolvedValueOnce(ACCEPTED).mockResolvedValueOnce(USED);
    const { scan } = await renderApp(verify);
    await scan(JSON.stringify(RESPONSE));
    await scan(JSON.stringify(RESPONSE) + " ");
    expect(verify).toHaveBeenCalledTimes(2);
    expect(count()).toBe("1");
    expect(screen.getByText(/1 red/)).toBeTruthy();
    const items = within(screen.getByRole("list", { name: "Son girişler" })).getAllByRole("listitem");
    expect(items.map((li) => li.dataset.result)).toEqual(["rejected", "accepted"]);
    expect(items[0].textContent).toContain(REASON_TEXT.already_used);
  });

  it("does not count unreadable QRs or server errors", async () => {
    const verify = vi.fn().mockRejectedValue(new NetworkError(new Error("down")));
    const { scan } = await renderApp(verify);
    await scan("not a ticket");
    await scan(JSON.stringify(RESPONSE));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(count()).toBe("0");
    expect(screen.queryByRole("list", { name: "Son girişler" })).toBeNull();
  });

  it("keeps the count over a reload of the page", async () => {
    let log = emptyLog();
    for (let i = 0; i < 3; i += 1) log = recordEntry(log, { kind: "accepted", ticketId: `t${i}:0` }, clock - i);
    const storage = memoryStorage({
      "campus-tickets-gate-settings": JSON.stringify(SETTINGS),
      [KEY]: JSON.stringify(log),
    });
    await renderApp(vi.fn(), storage);
    expect(count()).toBe("3");
    expect(screen.getByText(/son 15 dakikada 3 giriş/)).toBeTruthy();
  });

  it("resets after a confirmation", async () => {
    const { scan, storage } = await renderApp(vi.fn().mockResolvedValue(ACCEPTED));
    await scan(JSON.stringify(RESPONSE));
    fireEvent.click(screen.getByRole("button", { name: "Sayacı sıfırla…" }));
    fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    expect(count()).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Sayacı sıfırla…" }));
    expect(screen.getByText(/zincirdeki girişler etkilenmez/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sıfırla" }));
    expect(count()).toBe("0");
    expect(storage.map.has(KEY)).toBe(false);
  });
});

describe("EntryCounter", () => {
  afterEach(cleanup);

  it(`shows only the last ${VISIBLE_ENTRIES} entries and marks offline ones`, () => {
    let log = emptyLog();
    for (let i = 0; i < 15; i += 1) {
      log = recordEntry(log, { kind: "accepted", ticketId: `${i}`.padStart(64, "0") + ":1", offline: i === 14 }, i * 1000);
    }
    render(<EntryCounter log={log} nowMs={20_000} onReset={() => {}} />);
    const items = within(screen.getByRole("list", { name: "Son girişler" })).getAllByRole("listitem");
    expect(items).toHaveLength(VISIBLE_ENTRIES);
    expect(items[0].textContent).toContain("(çevrimdışı)");
    expect(screen.getByText(/1 çevrimdışı doğrulandı/)).toBeTruthy();
    expect(screen.getByTestId("entry-count").textContent).toBe("15");
  });

  it("falls back to a plain word for an unknown reason", () => {
    const log = recordEntry(emptyLog(), { kind: "rejected", ticketId: null, reason: "brand_new" }, 0);
    render(<EntryCounter log={log} nowMs={0} onReset={() => {}} />);
    const [item] = within(screen.getByRole("list", { name: "Son girişler" })).getAllByRole("listitem");
    expect(item.textContent).toContain("Reddedildi");
    expect(item.textContent).toContain("—");
  });
});
