// @vitest-environment jsdom
// GATE-08: offline signature checks against the downloaded list, local used tickets and nonces.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { NetworkError } from "../../apps/gate-scanner/src/api/gateApi.js";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { openTicketStore } from "../../apps/gate-scanner/src/offline/ticketStore.js";
import {
  createLocalChallenge,
  messageDigest,
  verifyOffline,
} from "../../apps/gate-scanner/src/offline/verifyOffline.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const { challenge: CHALLENGE, response: RESPONSE, privkey_test_only: PRIV } = vectors.valid[0];
const EVENT = CHALLENGE.event_id;
const IN_TIME = (CHALLENGE.issued_at + 5) * 1000;
const SCRIPT = "51";

const LIST = {
  event_id: EVENT,
  generated_at: "2027-05-14T14:00:00Z",
  tickets: [
    { ticket_id: RESPONSE.ticket_id, outpoint: RESPONSE.outpoint, holder_pubkey: RESPONSE.pubkey, witness_script_hex: SCRIPT },
    { ticket_id: `${"cc".repeat(32)}:1`, outpoint: `${"dd".repeat(32)}:0`, holder_pubkey: `03${"44".repeat(32)}`, witness_script_hex: SCRIPT },
  ],
};

let names = 0;
async function freshStore(list = LIST) {
  const store = await openTicketStore({ indexedDB: new IDBFactory(), IDBKeyRange, name: `gate-${names++}` });
  if (list) await store.replaceList(list);
  return store;
}

// The test side signs with the workspace's noble (v1 API), the app verifies with its own (v2).
function signed(fields) {
  const sig = secp256k1.sign(messageDigest(fields), hexToBytes(PRIV), { lowS: true });
  return { ...fields, sig: sig.toCompactHex() };
}

describe("verifyOffline", () => {
  it("accepts the contract's valid vectors once, then already_used", async () => {
    const store = await freshStore();
    const first = await verifyOffline(RESPONSE, { challenge: CHALLENGE, store, nowMs: IN_TIME });
    expect(first).toEqual({ result: "accepted", ticket_id: RESPONSE.ticket_id, first_checkin_at: new Date(IN_TIME).toISOString().replace(/\.\d{3}Z$/, "Z"), offline: true });
    const challenge2 = { ...CHALLENGE, nonce: "ee".repeat(32) };
    const again = signed({ ...RESPONSE, nonce: challenge2.nonce });
    const second = await verifyOffline(again, { challenge: challenge2, store, nowMs: IN_TIME + 60_000 - 10_000 });
    expect(second).toMatchObject({ result: "rejected", reason: "already_used", first_checkin_at: first.first_checkin_at });
    expect((await store.listUsed(EVENT)).map((u) => u.ticket_id)).toEqual([RESPONSE.ticket_id]);
  });

  it.each(vectors.invalid.map((v) => [v.description, v]))("invalid vector: %s", async (_, vector) => {
    const store = await freshStore();
    const challenge = { ...CHALLENGE, nonce: vector.response.nonce ?? CHALLENGE.nonce };
    const verdict = await verifyOffline(vector.response, { challenge, store, nowMs: IN_TIME });
    expect(verdict).toMatchObject({ result: "rejected", reason: vector.expected_reason });
  });

  it("checks time, then nonce, then holder", async () => {
    const store = await freshStore();
    const at = (nowMs, response = RESPONSE, challenge = CHALLENGE) =>
      verifyOffline(response, { challenge, store, nowMs });
    expect((await at(CHALLENGE.expires_at * 1000 + 1000)).reason).toBe("challenge_expired");
    expect((await at(IN_TIME, RESPONSE, { ...CHALLENGE, nonce: "ab".repeat(32) })).reason).toBe("unknown_nonce");
    expect((await at(IN_TIME, RESPONSE, null)).reason).toBe("unknown_nonce");
    expect((await verifyOffline(RESPONSE, { challenge: CHALLENGE, store, nowMs: IN_TIME, gateId: "south-2" })).reason).toBe("unknown_nonce");

    const stranger = signed({ ...RESPONSE, ticket_id: `${"cc".repeat(32)}:1`, outpoint: `${"dd".repeat(32)}:0` });
    expect(await at(IN_TIME, stranger)).toMatchObject({ reason: "not_holder", ticket_id: stranger.ticket_id });
    // That attempt burned the nonce, as on the API.
    expect((await at(IN_TIME)).reason).toBe("nonce_reused");
  });

  it("refuses a ticket that moved or is not on the list", async () => {
    const moved = await freshStore({ ...LIST, tickets: [{ ...LIST.tickets[0], outpoint: `${"ef".repeat(32)}:0` }] });
    expect((await verifyOffline(RESPONSE, { challenge: CHALLENGE, store: moved, nowMs: IN_TIME })).reason).toBe("not_holder");
    const empty = await freshStore({ ...LIST, tickets: [] });
    expect((await verifyOffline(RESPONSE, { challenge: CHALLENGE, store: empty, nowMs: IN_TIME })).reason).toBe("not_holder");
  });

  it("makes local challenges with fresh nonces and at most 120 s", () => {
    const a = createLocalChallenge({ eventId: EVENT, gateId: "north-1" }, 1_810_317_600_500);
    const b = createLocalChallenge({ eventId: EVENT, gateId: "north-1" }, 1_810_317_600_500);
    expect(a).toMatchObject({ v: 1, type: "gate-challenge", issued_at: 1_810_317_600, expires_at: 1_810_317_660 });
    expect(a.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(a.nonce).not.toBe(b.nonce);
    expect(Object.keys(a).sort()).toEqual(Object.keys(CHALLENGE).sort());
  });
});

describe("local records", () => {
  it("first scan of a ticket wins, also when two race", async () => {
    const store = await freshStore();
    const results = await Promise.all([
      store.markUsed(EVENT, RESPONSE.ticket_id, { at: "2027-05-14T18:00:00Z", gateId: "north-1" }),
      store.markUsed(EVENT, RESPONSE.ticket_id, { at: "2027-05-14T18:00:01Z", gateId: "north-1" }),
    ]);
    expect(results.filter((r) => r.accepted)).toHaveLength(1);
    const loser = results.find((r) => !r.accepted);
    expect(loser.first.at).toBe(results.find((r) => r.accepted).entry.at);
    expect(await store.countUsed(EVENT)).toBe(1);
    expect(await store.getUsed(EVENT, RESPONSE.ticket_id)).toMatchObject({ gate_id: "north-1", synced: false });
    expect(await store.countUsed("other-event")).toBe(0);
  });

  it("a nonce is answered once per event", async () => {
    const store = await freshStore();
    expect(await store.consumeNonce(EVENT, "ab".repeat(32))).toBe(true);
    expect(await store.consumeNonce(EVENT, "ab".repeat(32))).toBe(false);
    expect(await store.consumeNonce("other", "ab".repeat(32))).toBe(true);
  });

  it("upgrades a version 1 database and keeps its lists", async () => {
    const indexedDB = new IDBFactory();
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("old-gate", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("lists", { keyPath: "event_id" });
        const tickets = db.createObjectStore("tickets", { keyPath: ["event_id", "ticket_id"] });
        tickets.createIndex("by_outpoint", ["event_id", "outpoint"], { unique: true });
        tickets.put({ ...LIST.tickets[0], event_id: EVENT });
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
    const store = await openTicketStore({ indexedDB, IDBKeyRange, name: "old-gate" });
    expect(await store.getTicket(EVENT, RESPONSE.ticket_id)).toMatchObject({ holder_pubkey: RESPONSE.pubkey });
    expect((await store.markUsed(EVENT, RESPONSE.ticket_id, { at: "x", gateId: "g" })).accepted).toBe(true);
  });
});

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
async function settle() {
  for (let i = 0; i < 30; i += 1) await act(() => vi.advanceTimersByTimeAsync(10));
}

describe("offline mode on the check-in screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function station({ challengeFails, verifyFails }) {
    const indexedDB = new IDBFactory();
    const seeded = await openTicketStore({ indexedDB, IDBKeyRange, name: "station" });
    await seeded.replaceList(LIST);
    seeded.close();
    const api = {
      createChallenge: challengeFails
        ? vi.fn().mockRejectedValue(new NetworkError(new TypeError("offline")))
        : vi.fn().mockResolvedValue(CHALLENGE),
      verify: verifyFails ? vi.fn().mockRejectedValue(new NetworkError(new TypeError("offline"))) : vi.fn(),
      getTicketList: vi.fn(),
    };
    const storage = new Map([["campus-tickets-gate-settings", JSON.stringify({ eventId: EVENT, gateId: "north-1" })]]);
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
    for (let i = 0; i < 5; i += 1) await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    return { api, show: (value) => (frame = toImageData(qrMatrix(JSON.stringify(value)))) };
  }

  it("makes its own challenge without a server and accepts a signed answer", async () => {
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((bytes) => bytes.fill(7));
    const { api, show } = await station({ challengeFails: true });
    expect(screen.getByText("Çevrimdışı mod.")).toBeTruthy();
    const local = { ...CHALLENGE, nonce: "07".repeat(32), issued_at: Math.floor(IN_TIME / 1000), expires_at: Math.floor(IN_TIME / 1000) + 60 };
    show(signed({ ...RESPONSE, nonce: local.nonce, issued_at: local.issued_at, expires_at: local.expires_at }));
    await settle();
    expect(api.verify).not.toHaveBeenCalled();
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    expect(screen.getByText(/Çevrimdışı doğrulandı/)).toBeTruthy();
  });

  it("falls back to the list when verify cannot reach the server", async () => {
    const { api, show } = await station({ verifyFails: true });
    expect(screen.queryByText("Çevrimdışı mod.")).toBeNull();
    show(RESPONSE);
    await settle();
    expect(api.verify).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Giriş onaylandı.")).toBeTruthy();
    expect(screen.getByText(/Çevrimdışı doğrulandı/)).toBeTruthy();
  });
});
