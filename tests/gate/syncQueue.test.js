// GATE-09: the sync queue sends offline entries to POST /gate/sync and survives
// network outages: no entry is lost, none is counted twice, first entry wins.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { ApiError, NetworkError } from "../../apps/gate-scanner/src/api/gateApi.js";
import { openTicketStore } from "../../apps/gate-scanner/src/offline/ticketStore.js";
import {
  RETRY_MAX_MS,
  createSyncQueue,
  outcomeFor,
  retryDelay,
} from "../../apps/gate-scanner/src/offline/syncQueue.js";

const EVENT = "spring-fest";
const T0 = Date.parse("2027-05-14T18:00:00Z");
const ticket = (n) => `${n.toString(16).padStart(64, "0")}:0`;
const nonce = (gate, n) => `${gate.length.toString(16)}${n.toString(16).padStart(63, "0")}`;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const secondsIso = (s) => iso(s * 1000);

let names = 0;
async function gateStore() {
  return openTicketStore({ indexedDB: new IDBFactory(), IDBKeyRange, name: `sync-${names++}` });
}

/** Let `gate` in `n` (ticket number) at `atMs`, as verifyOffline records it. */
async function admit(store, gate, n, atMs) {
  const response = { v: 1, type: "gate-response", event_id: EVENT, gate_id: gate, ticket_id: ticket(n), nonce: nonce(gate, n) };
  const { accepted } = await store.markUsed(EVENT, ticket(n), { at: iso(atMs), gateId: gate, response });
  expect(accepted).toBe(true);
}

/**
 * The API's /gate/sync rules in a few lines: first entry wins across gates,
 * the same (gate, nonce) again is already_synced. `faults` is consumed one per
 * call: "down" (never reaches the API), "lost" (recorded, answer lost),
 * "partial" (an answer missing the last result) or an HTTP status.
 */
function fakeApi() {
  const first = new Map(); // ticket -> { gate, at }
  const seen = new Set(); // gate/nonce
  const calls = [];
  const faults = [];
  const firstOf = (id) => ({ first_checkin_at: secondsIso(first.get(id).at), first_gate_id: first.get(id).gate });
  return {
    first,
    calls,
    faults,
    async syncCheckins({ eventId, gateId, entries }) {
      const fault = faults.shift();
      calls.push({ gateId, tickets: entries.map((e) => e.response.ticket_id), fault });
      expect(eventId).toBe(EVENT);
      if (fault === "down") throw new NetworkError(new TypeError("Failed to fetch"));
      if (typeof fault === "number") throw new ApiError(fault, { title: `HTTP ${fault}` });
      const results = entries.map(({ response, checked_in_at: at }, index) => {
        const id = response.ticket_id;
        const key = `${gateId}/${response.nonce}`;
        if (seen.has(key)) return { index, ticket_id: id, result: "already_synced", ...firstOf(id) };
        seen.add(key);
        const current = first.get(id);
        if (current && current.at <= at) return { index, ticket_id: id, result: "duplicate", ...firstOf(id) };
        first.set(id, { gate: gateId, at });
        const result = { index, ticket_id: id, result: "accepted", ...firstOf(id) };
        if (current) result.superseded = { gate_id: current.gate, checked_in_at: secondsIso(current.at) };
        return result;
      });
      if (fault === "lost") throw new NetworkError(new Error("connection reset"));
      return { event_id: eventId, gate_id: gateId, results: fault === "partial" ? results.slice(0, -1) : results, summary: {} };
    },
  };
}

/** Timers the test runs by hand. */
function manualTimers() {
  const timers = new Map();
  let next = 1;
  return {
    timers,
    schedule: (fn, ms) => {
      timers.set(next, { fn, ms });
      return next++;
    },
    cancel: (handle) => timers.delete(handle),
    /** Run the one pending timer; returns its delay. */
    async fire() {
      expect(timers.size).toBe(1);
      const [[handle, { fn, ms }]] = timers;
      timers.delete(handle);
      fn();
      return ms;
    },
  };
}

function queueFor(store, api, gate = "north-1", options = {}) {
  const clock = manualTimers();
  const states = [];
  const queue = createSyncQueue({
    api,
    store,
    eventId: EVENT,
    gateId: gate,
    now: () => T0 + 3_600_000,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onChange: (s) => states.push(s.status),
    ...options,
  });
  return { queue, clock, states };
}

describe("retry delays", () => {
  it("double from 2 s and stop at 60 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryDelay)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    expect(retryDelay(1000)).toBe(RETRY_MAX_MS);
  });
});

describe("sending", () => {
  it("sends every pending entry oldest first, in batches, and stores each answer", async () => {
    const store = await gateStore();
    for (let n = 7; n >= 1; n -= 1) await admit(store, "north-1", n, T0 + n * 1000);
    const api = fakeApi();
    const { queue } = queueFor(store, api, "north-1", { batchSize: 3 });
    const state = await queue.sync();
    expect(state).toMatchObject({ status: "idle", sent: 7, error: null, attempt: 0 });
    expect(api.calls.map((c) => c.tickets)).toEqual([
      [ticket(1), ticket(2), ticket(3)],
      [ticket(4), ticket(5), ticket(6)],
      [ticket(7)],
    ]);
    expect(await store.pendingEntries(EVENT)).toEqual([]);
    const summary = await store.syncSummary(EVENT);
    expect(summary).toMatchObject({ pending: 0, synced: 7, conflicts: [] });
    expect((await store.getUsed(EVENT, ticket(4))).outcome).toEqual({
      result: "accepted",
      first_checkin_at: iso(T0 + 4000),
      first_gate_id: "north-1",
    });
  });

  it("sends nothing when nothing waits, and runs once for calls made together", async () => {
    const store = await gateStore();
    const api = fakeApi();
    const { queue } = queueFor(store, api);
    await queue.sync();
    expect(api.calls).toEqual([]);
    await admit(store, "north-1", 1, T0);
    const [a, b] = [queue.sync(), queue.sync()];
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(api.calls).toHaveLength(1);
  });

  it("also sends entries let in while a batch was on its way", async () => {
    const store = await gateStore();
    await admit(store, "north-1", 1, T0);
    const api = fakeApi();
    const send = api.syncCheckins;
    let once = true;
    api.syncCheckins = async (body) => {
      if (once) {
        once = false;
        await admit(store, "north-1", 2, T0 + 5000);
      }
      return send(body);
    };
    const { queue } = queueFor(store, api);
    expect(await queue.sync()).toMatchObject({ status: "idle", sent: 2 });
    expect(api.calls.map((c) => c.tickets)).toEqual([[ticket(1)], [ticket(2)]]);
  });

  it("never sends entries saved without the signed answer (database version 2)", async () => {
    const store = await gateStore();
    await store.markUsed(EVENT, ticket(1), { at: iso(T0), gateId: "north-1" });
    await admit(store, "north-1", 2, T0 + 1000);
    const api = fakeApi();
    await queueFor(store, api).queue.sync();
    expect(api.calls.map((c) => c.tickets)).toEqual([[ticket(2)]]);
    expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 0, unsendable: 1, synced: 1 });
  });
});

describe("network outages", () => {
  it("waits with growing delays while the API is down, then sends everything once", async () => {
    const store = await gateStore();
    for (let n = 1; n <= 4; n += 1) await admit(store, "north-1", n, T0 + n * 1000);
    const api = fakeApi();
    api.faults.push("down", "down", 503, "down");
    const { queue, clock, states } = queueFor(store, api, "north-1", { batchSize: 2 });

    expect(await queue.sync()).toMatchObject({ status: "waiting", error: { kind: "network" }, attempt: 1, retryAt: T0 + 3_600_000 + 2000 });
    const delays = [];
    for (let i = 0; i < 3; i += 1) {
      delays.push(await clock.fire());
      await queue.sync(); // joins the run the timer started
    }
    expect(delays).toEqual([2000, 4000, 8000]);
    expect(queue.getState()).toMatchObject({ status: "waiting", attempt: 4 });
    expect(queue.getState().error).toEqual({ kind: "network", status: null });
    expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 4, synced: 0 });

    expect(await clock.fire()).toBe(16000);
    const done = await queue.sync();
    expect(done).toMatchObject({ status: "idle", sent: 4, attempt: 0, error: null });
    expect(clock.timers.size).toBe(0);
    expect(states).toContain("waiting");
    // The four failed calls reached the API zero times; the last run sent each entry once.
    const delivered = api.calls.filter((c) => c.fault === undefined).flatMap((c) => c.tickets);
    expect(delivered).toEqual([ticket(1), ticket(2), ticket(3), ticket(4)]);
  });

  it("keeps what one batch recorded when the network drops before the next", async () => {
    const store = await gateStore();
    for (let n = 1; n <= 5; n += 1) await admit(store, "north-1", n, T0 + n * 1000);
    const api = fakeApi();
    api.faults.push(undefined, "down");
    const { queue, clock } = queueFor(store, api, "north-1", { batchSize: 3 });
    expect(await queue.sync()).toMatchObject({ status: "waiting" });
    expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 2, synced: 3 });
    await clock.fire();
    expect(await queue.sync()).toMatchObject({ status: "idle", sent: 5 });
    expect(api.calls.map((c) => c.tickets.length)).toEqual([3, 2, 2]);
  });

  it("resends a batch whose answer was lost and learns its result from already_synced", async () => {
    const north = await gateStore();
    await admit(north, "north-1", 1, T0 + 10_000);
    await admit(north, "north-1", 2, T0 + 20_000);
    const api = fakeApi();
    // Another gate let ticket 2 in earlier; its sync lands while north-1's answer is lost.
    const south = await gateStore();
    await admit(south, "south-2", 2, T0 + 5_000);
    api.faults.push("lost");
    const { queue, clock } = queueFor(north, api);
    expect(await queue.sync()).toMatchObject({ status: "waiting", error: { kind: "network" } });
    expect(await north.syncSummary(EVENT)).toMatchObject({ pending: 2 });
    await queueFor(south, api, "south-2").queue.sync();

    await clock.fire();
    expect(await queue.sync()).toMatchObject({ status: "idle", sent: 2 });
    const one = (await north.getUsed(EVENT, ticket(1))).outcome;
    const two = (await north.getUsed(EVENT, ticket(2))).outcome;
    expect(one).toMatchObject({ result: "accepted", resent: true, first_gate_id: "north-1" });
    expect(two).toMatchObject({ result: "duplicate", resent: true, first_gate_id: "south-2", first_checkin_at: iso(T0 + 5_000) });
    // The API holds one check-in per ticket, the earliest.
    expect([...api.first]).toEqual([
      [ticket(1), { gate: "north-1", at: (T0 + 10_000) / 1000 }],
      [ticket(2), { gate: "south-2", at: (T0 + 5_000) / 1000 }],
    ]);
  });

  it("retries a 5xx, stops on a refused gate token or request and does not retry those", async () => {
    for (const [status, kind, final] of [
      [500, "server", "waiting"],
      [502, "server", "waiting"],
      [401, "auth", "stopped"],
      [403, "auth", "stopped"],
      [422, "refused", "stopped"],
    ]) {
      const store = await gateStore();
      await admit(store, "north-1", 1, T0);
      const api = fakeApi();
      api.faults.push(status);
      const { queue, clock } = queueFor(store, api);
      expect(await queue.sync()).toMatchObject({ status: final, error: { kind, status } });
      expect(clock.timers.size).toBe(final === "waiting" ? 1 : 0);
      expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 1 });
      // The operator fixes it and presses "Şimdi gönder".
      expect(await queue.sync()).toMatchObject({ status: "idle", sent: 1 });
      expect(clock.timers.size).toBe(0);
    }
  });

  it("retries an answer that leaves entries out instead of sending them forever", async () => {
    const store = await gateStore();
    await admit(store, "north-1", 1, T0);
    await admit(store, "north-1", 2, T0 + 1000);
    const api = fakeApi();
    api.faults.push("partial");
    const { queue, clock } = queueFor(store, api);
    expect(await queue.sync()).toMatchObject({ status: "waiting", error: { kind: "server", status: 502 } });
    expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 1, synced: 1 });
    await clock.fire();
    expect(await queue.sync()).toMatchObject({ status: "idle" });
    expect(api.calls.map((c) => c.tickets)).toEqual([[ticket(1), ticket(2)], [ticket(2)]]);
  });

  it("stops retrying once closed", async () => {
    const store = await gateStore();
    await admit(store, "north-1", 1, T0);
    const api = fakeApi();
    api.faults.push("down");
    const { queue, clock } = queueFor(store, api);
    await queue.sync();
    expect(clock.timers.size).toBe(1);
    queue.close();
    expect(clock.timers.size).toBe(0);
    await queue.sync();
    expect(api.calls).toHaveLength(1);
  });
});

describe("conflicts between gates", () => {
  it("first entry wins whichever gate syncs first; each gate learns where it stands", async () => {
    const north = await gateStore();
    const south = await gateStore();
    // Ticket 1: north first. Ticket 2: south first, but north syncs first.
    await admit(north, "north-1", 1, T0 + 1000);
    await admit(south, "south-2", 1, T0 + 9000);
    await admit(north, "north-1", 2, T0 + 8000);
    await admit(south, "south-2", 2, T0 + 2000);
    const api = fakeApi();
    await queueFor(north, api).queue.sync();
    await queueFor(south, api, "south-2").queue.sync();

    const northSummary = await north.syncSummary(EVENT);
    expect(northSummary.conflicts).toEqual([]); // north does not hear it was replaced later
    const southSummary = await south.syncSummary(EVENT);
    expect(southSummary.conflicts.map((e) => [e.ticket_id, e.outcome.result])).toEqual([
      [ticket(2), "accepted"],
      [ticket(1), "duplicate"],
    ]);
    expect(southSummary.conflicts[0].outcome.superseded).toEqual({ gate_id: "north-1", checked_in_at: iso(T0 + 8000) });
    expect(southSummary.conflicts[1].outcome).toMatchObject({ first_gate_id: "north-1", first_checkin_at: iso(T0 + 1000) });
    expect([...api.first.values()].map((f) => f.gate)).toEqual(["north-1", "south-2"]);
  });

  it("keeps a rejected entry with its reason", async () => {
    const store = await gateStore();
    await admit(store, "north-1", 1, T0);
    const api = {
      syncCheckins: async () => ({ results: [{ index: 0, ticket_id: ticket(1), result: "rejected", reason: "not_holder" }] }),
    };
    await queueFor(store, api).queue.sync();
    const [entry] = (await store.syncSummary(EVENT)).conflicts;
    expect(entry.outcome).toEqual({ result: "rejected", reason: "not_holder" });
  });

  it("stores an answer only for the entry it was about", async () => {
    const store = await gateStore();
    await admit(store, "north-1", 1, T0);
    const stored = await store.recordOutcomes(EVENT, [
      { ticket_id: ticket(1), nonce: "ff".repeat(32), outcome: { result: "accepted" } },
      { ticket_id: ticket(9), nonce: nonce("north-1", 9), outcome: { result: "accepted" } },
    ]);
    expect(stored).toBe(0);
    expect(await store.syncSummary(EVENT)).toMatchObject({ pending: 1, synced: 0 });
  });
});

describe("outcomeFor", () => {
  const stored = { gate_id: "north-1", checked_in_at: (T0 + 1000) / 1000 };
  it("keeps the API's fields and turns already_synced into what the first send said", () => {
    expect(outcomeFor(stored, { index: 0, ticket_id: ticket(1), result: "duplicate", first_checkin_at: iso(T0), first_gate_id: "x" })).toEqual({
      result: "duplicate",
      first_checkin_at: iso(T0),
      first_gate_id: "x",
    });
    const ours = { result: "already_synced", first_checkin_at: iso(T0 + 1000), first_gate_id: "north-1" };
    expect(outcomeFor(stored, ours)).toMatchObject({ result: "accepted", resent: true });
    expect(outcomeFor(stored, { ...ours, first_gate_id: "south-2" }).result).toBe("duplicate");
    expect(outcomeFor(stored, { ...ours, first_checkin_at: iso(T0) }).result).toBe("duplicate");
    expect(outcomeFor(stored, { result: "already_synced" }).result).toBe("duplicate");
  });
});
