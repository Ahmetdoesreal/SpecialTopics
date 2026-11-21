// GATE-11: the gate's entry counter and recent entries, kept on the device.
import { describe, expect, it } from "vitest";
import {
  RECENT_LIMIT,
  clearEntryLog,
  emptyLog,
  entryKey,
  loadEntryLog,
  recentRate,
  recordEntry,
  saveEntryLog,
  shortTicket,
} from "../../apps/gate-scanner/src/entries/entryLog.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
    map,
  };
}

const TICKET = `${"ab".repeat(32)}:4`;
const accepted = { kind: "accepted", ticketId: TICKET, offline: false };
const rejected = { kind: "rejected", ticketId: TICKET, reason: "already_used", offline: false };

describe("recordEntry", () => {
  it("counts verdicts and keeps the newest first", () => {
    let log = emptyLog();
    log = recordEntry(log, accepted, 1000);
    log = recordEntry(log, rejected, 2000);
    log = recordEntry(log, { ...accepted, offline: true }, 3000);
    expect([log.accepted, log.rejected, log.offline]).toEqual([2, 1, 1]);
    expect(log.recent.map((e) => [e.at, e.result, e.reason, e.offline])).toEqual([
      [3000, "accepted", null, true],
      [2000, "rejected", "already_used", false],
      [1000, "accepted", null, false],
    ]);
  });

  it("ignores unreadable QRs, network and token errors", () => {
    const log = emptyLog();
    for (const verdict of [{ kind: "local", reason: "not_json" }, { kind: "error" }, { kind: "auth", status: 401 }, null]) {
      expect(recordEntry(log, verdict, 1)).toBe(log);
    }
  });

  it("keeps only the last entries but counts all of them", () => {
    let log = emptyLog();
    for (let i = 0; i < RECENT_LIMIT + 5; i += 1) log = recordEntry(log, accepted, i);
    expect(log.accepted).toBe(RECENT_LIMIT + 5);
    expect(log.recent).toHaveLength(RECENT_LIMIT);
    expect(log.recent[0].at).toBe(RECENT_LIMIT + 4);
  });

  it("stores no wallet key, only ticket, time and reason", () => {
    const log = recordEntry(emptyLog(), { ...accepted, holderPubkey: "02" + "cc".repeat(32) }, 5);
    expect(Object.keys(log.recent[0]).sort()).toEqual(["at", "offline", "reason", "result", "ticketId"]);
    expect(JSON.stringify(log)).not.toContain("cc".repeat(32));
  });
});

describe("storage", () => {
  it("is kept per event and gate and survives a reload", () => {
    const storage = memoryStorage();
    const log = recordEntry(emptyLog(), accepted, 7);
    saveEntryLog(storage, "fest", "north", log);
    expect(loadEntryLog(storage, "fest", "north")).toEqual(log);
    expect(loadEntryLog(storage, "fest", "south")).toEqual(emptyLog());
    expect([...storage.map.keys()]).toEqual([entryKey("fest", "north")]);
  });

  it("reads broken or tampered data as an empty or cleaned log", () => {
    const key = entryKey("e", "g");
    expect(loadEntryLog(memoryStorage({ [key]: "{" }), "e", "g")).toEqual(emptyLog());
    expect(loadEntryLog(memoryStorage({ [key]: "7" }), "e", "g")).toEqual(emptyLog());
    const tampered = {
      accepted: -3,
      rejected: "x",
      offline: 1.5,
      recent: [{ at: 1, result: "accepted", ticketId: TICKET, reason: null }, { at: "x", result: "hacked" }, null],
    };
    const log = loadEntryLog(memoryStorage({ [key]: JSON.stringify(tampered) }), "e", "g");
    expect([log.accepted, log.rejected, log.offline]).toEqual([0, 0, 0]);
    expect(log.recent).toHaveLength(1);
  });

  it("does not throw when storage is full or missing", () => {
    const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(() => saveEntryLog(full, "e", "g", emptyLog())).not.toThrow();
    expect(loadEntryLog(undefined, "e", "g")).toEqual(emptyLog());
  });

  it("clears one gate's log", () => {
    const storage = memoryStorage();
    saveEntryLog(storage, "e", "g", recordEntry(emptyLog(), accepted, 1));
    expect(clearEntryLog(storage, "e", "g")).toEqual(emptyLog());
    expect(storage.map.size).toBe(0);
  });
});

describe("helpers", () => {
  it("counts accepted entries of the last 15 minutes", () => {
    let log = emptyLog();
    log = recordEntry(log, accepted, 0);
    log = recordEntry(log, rejected, 10 * 60_000);
    log = recordEntry(log, accepted, 14 * 60_000);
    log = recordEntry(log, accepted, 16 * 60_000);
    expect(recentRate(log, 16 * 60_000)).toBe(2);
    expect(recentRate(log, 16 * 60_000, 60_000)).toBe(1);
  });

  it("shortens ticket ids", () => {
    expect(shortTicket(TICKET)).toBe("abababab…:4");
    expect(shortTicket("deadbeefcafe")).toBe("deadbeef…");
    expect(shortTicket(null)).toBe("—");
  });
});
