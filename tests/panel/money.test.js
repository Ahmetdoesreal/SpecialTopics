// PANEL-01: money text <-> integer minor units, without floating point.
import { describe, expect, it } from "vitest";
import { formatMoney, parseMoney } from "../../apps/organizer-panel/src/events/money.js";

describe("parseMoney", () => {
  it.each([
    ["250", 25000],
    ["250.5", 25050],
    ["250,50", 25050],
    [" 0.1 ", 10],
    ["0", 0],
    ["0.29", 29], // 0.29 * 100 = 28.999999999999996 in floating point
    ["1.10", 110],
  ])("%j -> %d", (text, minor) => {
    expect(parseMoney(text)).toBe(minor);
  });

  it.each(["", "abc", "-1", "1.234", "1,2,3", "1e3", "12.", ".5", "99999999999999"])(
    "rejects %j",
    (text) => {
      expect(parseMoney(text)).toBeNull();
    },
  );

  it("rejects non-strings", () => {
    expect(parseMoney(250)).toBeNull();
    expect(parseMoney(null)).toBeNull();
  });
});

describe("formatMoney", () => {
  it.each([
    [25000, "250.00"],
    [25050, "250.50"],
    [5, "0.05"],
    [0, "0.00"],
  ])("%d -> %s", (minor, text) => {
    expect(formatMoney(minor)).toBe(text);
  });

  it("round-trips with parseMoney", () => {
    for (const minor of [0, 1, 99, 100, 12345, 2500000]) {
      expect(parseMoney(formatMoney(minor))).toBe(minor);
    }
  });

  it("rejects negatives and fractions", () => {
    expect(() => formatMoney(-1)).toThrow();
    expect(() => formatMoney(1.5)).toThrow();
  });
});
