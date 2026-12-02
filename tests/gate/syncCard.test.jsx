// @vitest-environment jsdom
// GATE-09: on the check-in screen, entries let in offline are sent when the API
// is back, outages are shown with the next retry, and conflicts are explained.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { ApiError, NetworkError } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { SYNC_ERROR_TEXT, SyncCard, conflictText } from "../../apps/gate-scanner/src/offline/SyncCard.jsx";
import { openTicketStore } from "../../apps/gate-scanner/src/offline/ticketStore.js";
import { messageDigest } from "../../apps/gate-scanner/src/offline/verifyOffline.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const { challenge: CHALLENGE, response: RESPONSE, privkey_test_only: PRIV } = vectors.valid[0];
const EVENT = CHALLENGE.event_id;
const GATE = CHALLENGE.gate_id;
const IN_TIME = (CHALLENGE.issued_at + 5) * 1000;
const TIME = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const LIST = {
  event_id: EVENT,
  generated_at: "2027-05-14T14:00:00Z",
  tickets: [{ ticket_id: RESPONSE.ticket_id, outpoint: RESPONSE.outpoint, holder_pubkey: RESPONSE.pubkey, witness_script_hex: "51" }],
};

function signed(fields) {
  const sig = secp256k1.sign(messageDigest(fields), hexToBytes(PRIV), { lowS: true });
  return { ...fields, sig: sig.toCompactHex() };
}

function toImageData(matrix, scale = 4, margin = 4) {
  const size = (matrix.length + 2 * margin) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  matrix.forEach((cells, row) =>
    cells.forEach((dark, col) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy += 1)
        for (let dx = 0; dx < scale; dx += 1) {
          const i = (((row + margin) * scale + dy) * size + (col + margin) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
    }),
  );
  return { data, width: size, height: size };
}

// fake-indexeddb schedules its work on timers, which are faked here: step them.
async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await act(() => vi.advanceTimersByTimeAsync(10));
}

const syncCard = () => screen.getByRole("heading", { name: "Çevrimdışı girişlerin senkronu" }).closest("section, div");
const fact = (id) => screen.getByTestId(id).textContent;

describe("sync on the check-in screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((bytes) => bytes.fill(7));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A station whose API is down; returns controls to bring it back and the sync mock. */
  async function offlineStation(syncCheckins) {
    const indexedDB = new IDBFactory();
    const seeded = await openTicketStore({ indexedDB, IDBKeyRange, name: "station" });
    await seeded.replaceList(LIST);
    seeded.close();
    let up = false;
    const api = {
      createChallenge: vi.fn(async () => {
        if (!up) throw new NetworkError(new TypeError("offline"));
        return { ...CHALLENGE, nonce: "ab".repeat(32) };
      }),
      verify: vi.fn(),
      getTicketList: vi.fn(),
      syncCheckins: vi.fn(syncCheckins),
    };
    const storage = new Map([["campus-tickets-gate-settings", JSON.stringify({ eventId: EVENT, gateId: GATE })]]);
    let frame = null;
    render(
      <App
        api={api}
        storage={{ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }}
        now={() => IN_TIME}
        offlineStore={{ openStore: () => openTicketStore({ indexedDB, IDBKeyRange, name: "station" }) }}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop() {} }] }) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 10_000 }}
      />,
    );
    await settle(5);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    expect(screen.getByText("Çevrimdışı mod.")).toBeTruthy();
    // The wallet answers this gate's own challenge.
    const issued = Math.floor(IN_TIME / 1000);
    const response = signed({ ...RESPONSE, nonce: "07".repeat(32), issued_at: issued, expires_at: issued + 60 });
    frame = toImageData(qrMatrix(JSON.stringify(response)));
    await settle();
    frame = null;
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    return {
      api,
      response,
      async serverBack() {
        up = true;
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yeni QR" })));
        await settle();
      },
    };
  }

  it("keeps the entry while offline and sends it once the API answers again", async () => {
    const { api, response, serverBack } = await offlineStation(async ({ entries }) => ({
      results: entries.map((e, index) => ({
        index,
        ticket_id: e.response.ticket_id,
        result: "accepted",
        first_checkin_at: new Date(e.checked_in_at * 1000).toISOString(),
        first_gate_id: GATE,
      })),
    }));
    expect(fact("sync-pending")).toBe("1");
    expect(api.syncCheckins).not.toHaveBeenCalled();

    await serverBack();
    expect(screen.queryByText("Çevrimdışı mod.")).toBeNull();
    expect(api.syncCheckins).toHaveBeenCalledTimes(1);
    expect(api.syncCheckins).toHaveBeenCalledWith({
      eventId: EVENT,
      gateId: GATE,
      entries: [{ response, checked_in_at: Math.floor(IN_TIME / 1000) }],
    });
    expect([fact("sync-pending"), fact("sync-synced")]).toEqual(["0", "1"]);
    expect(within(syncCard()).queryByRole("list", { name: "Çakışan girişler" })).toBeNull();
    expect(screen.getByRole("button", { name: "Şimdi gönder" }).disabled).toBe(true);
  });

  it("shows an outage with the next retry, and sends on the retry", async () => {
    let calls = 0;
    const { api, serverBack } = await offlineStation(async ({ entries }) => {
      calls += 1;
      if (calls === 1) throw new NetworkError(new TypeError("Failed to fetch"));
      return { results: entries.map((e, index) => ({ index, ticket_id: e.response.ticket_id, result: "accepted" })) };
    });
    await serverBack();
    const card = within(syncCard());
    expect(card.getByText("Girişler gönderilemedi.")).toBeTruthy();
    expect(card.getByText(new RegExp(SYNC_ERROR_TEXT.network.slice(0, 30)))).toBeTruthy();
    expect(card.getByText(/Yeniden deneme: 2 sn sonra\./)).toBeTruthy();
    expect(fact("sync-pending")).toBe("1");

    await act(() => vi.advanceTimersByTimeAsync(2000));
    await settle();
    expect(api.syncCheckins).toHaveBeenCalledTimes(2);
    expect(card.queryByText("Girişler gönderilemedi.")).toBeNull();
    expect([fact("sync-pending"), fact("sync-synced")]).toEqual(["0", "1"]);
  });

  it("stops on a refused gate token and sends when the operator asks", async () => {
    let refuse = true;
    const { api, serverBack } = await offlineStation(async ({ entries }) => {
      if (refuse) throw new ApiError(401, { title: "Unauthorized" });
      return { results: entries.map((e, index) => ({ index, ticket_id: e.response.ticket_id, result: "accepted" })) };
    });
    await serverBack();
    expect(within(syncCard()).getByText(SYNC_ERROR_TEXT.auth)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(api.syncCheckins).toHaveBeenCalledTimes(1); // no retry loop against a wrong token

    refuse = false;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Şimdi gönder" })));
    await settle();
    expect(api.syncCheckins).toHaveBeenCalledTimes(2);
    expect(fact("sync-pending")).toBe("0");
  });

  it("explains a conflict: another gate let the ticket in first", async () => {
    const earlier = "2027-05-14T17:58:09Z";
    const { serverBack } = await offlineStation(async ({ entries }) => ({
      results: entries.map((e, index) => ({
        index,
        ticket_id: e.response.ticket_id,
        result: "duplicate",
        first_checkin_at: earlier,
        first_gate_id: "south-2",
      })),
    }));
    await serverBack();
    const conflicts = screen.getByRole("list", { name: "Çakışan girişler" });
    const [item] = within(conflicts).getAllByRole("listitem");
    expect(item.dataset.conflict).toBe("duplicate");
    expect(item.textContent).toContain(`İkinci giriş: bu bilet south-2 kapısında ${TIME.format(new Date(earlier))} saatinde girmiş.`);
    expect(screen.getByRole("heading", { name: "Çakışmalar (1)" })).toBeTruthy();
  });
});

describe("conflict texts", () => {
  const at = "2027-05-14T18:00:00Z";
  const entry = (outcome) => ({ ticket_id: RESPONSE.ticket_id, at, outcome });
  const t = TIME.format(new Date(at));

  it("name the first gate and time, the reason, or the entry this one replaced", () => {
    expect(conflictText(entry({ result: "duplicate", first_gate_id: "north-1", first_checkin_at: at }), "north-1")).toBe(
      `İkinci giriş: bu bilet bu kapıda ${t} saatinde girmiş.`,
    );
    expect(conflictText(entry({ result: "duplicate" }), "north-1")).toBe("İkinci giriş: bu bilet daha önce kullanılmış.");
    expect(conflictText(entry({ result: "rejected", reason: "not_holder" }), "north-1")).toBe(
      "Sunucu reddetti: Bilet bu cüzdana ait değil.",
    );
    expect(conflictText(entry({ result: "rejected", reason: "wrong_gate" }), "north-1")).toBe("Sunucu reddetti: wrong_gate");
    expect(
      conflictText(entry({ result: "accepted", superseded: { gate_id: "south-2", checked_in_at: at } }), "north-1"),
    ).toBe(`İlk giriş sayıldı: south-2 kapısındaki ${t} girişinden önce.`);
  });

  it("the card stays hidden until an entry was let in offline", () => {
    const state = { status: "idle", error: null, retryAt: null, lastSyncAt: null };
    const { container } = render(
      <SyncCard state={state} summary={{ pending: 0, synced: 0, unsendable: 0, conflicts: [] }} sync={() => {}} gateId="g" nowMs={0} />,
    );
    expect(container.textContent).toBe("");
    cleanup();
    render(<SyncCard state={state} summary={{ pending: 0, synced: 0, unsendable: 2, conflicts: [] }} sync={() => {}} gateId="g" nowMs={0} />);
    expect(screen.getByText(/2 giriş uygulamanın eski sürümünde kaydedildi/)).toBeTruthy();
  });
});
