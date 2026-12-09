// @vitest-environment jsdom
// GATE-19: the gate's two nodes compared by block hash, not only by height.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { SPLIT_SEARCH_DEPTH, compareChains, splitText } from "../../apps/gate-scanner/src/chain/chainSplit.js";

afterEach(cleanup);

/** A fake node whose chain is `hashes` (index = height). */
function nodeOn(name, hashes) {
  return {
    name,
    rest: {
      chainInfo: vi.fn(async () => ({ network: "regtest", height: hashes.length - 1, tip: hashes.at(-1) })),
      headers: vi.fn(async (from) => [{ height: from, hash: hashes[from] }]),
    },
  };
}
const chain = (n, tag = "a", from = 0, base = []) => [
  ...base.slice(0, from),
  ...Array.from({ length: n - from }, (_, i) => `${tag}${from + i}`),
];

describe("compareChains", () => {
  it("sees the same tip, or one node behind on the same chain", async () => {
    const main = chain(120);
    expect(await compareChains(nodeOn("gate-north", main), nodeOn("gate-south", main))).toEqual({
      state: "same",
      height: 119,
      lag: 0,
    });
    const behind = await compareChains(nodeOn("gate-north", main), nodeOn("gate-south", main.slice(0, 118)));
    expect(behind).toEqual({ state: "behind", height: 117, lag: 2, behind: "gate-south" });
  });

  it("finds the last block two split chains share", async () => {
    const main = chain(120);
    const fork = chain(121, "b", 115, main);
    const result = await compareChains(nodeOn("gate-north", main), nodeOn("gate-south", fork));
    expect(result).toEqual({ state: "split", height: 119, lag: 1, forkAt: 114 });
    const deep = chain(120, "c", 10, main);
    expect((await compareChains(nodeOn("gate-north", main), nodeOn("gate-south", deep))).forkAt).toBeNull();
    expect(SPLIT_SEARCH_DEPTH).toBe(64);
  });

  it("does not guess when a node is down", async () => {
    const down = { name: "gate-south", rest: { chainInfo: async () => Promise.reject(new Error("down")) } };
    expect(await compareChains(nodeOn("gate-north", chain(5)), down)).toEqual({ state: "unknown" });
    // The higher node must give a header for the lower tip's height; this one cannot.
    const noHeaders = {
      name: "gate-north",
      rest: { chainInfo: async () => ({ height: 4, tip: "a4" }), headers: async () => Promise.reject(new Error("x")) },
    };
    expect(await compareChains(noHeaders, nodeOn("gate-south", chain(3)))).toEqual({ state: "unknown" });
  });

  it("says it in one line, or names the split", () => {
    expect(splitText({ state: "same", height: 119 }, "gate-north", "gate-south")).toBe(
      "gate-north ve gate-south aynı zincirde · blok 119",
    );
    expect(splitText({ state: "behind", lag: 2, behind: "gate-south" }, "gate-north", "gate-south")).toBe(
      "Aynı zincir; gate-south 2 blok geride",
    );
    expect(splitText({ state: "split", forkAt: 114 }, "gate-north", "gate-south")).toBe(
      "gate-north ve gate-south blok 114 sonrasında ayrıldı; biri terk edilecek bir dalda",
    );
    expect(splitText({ state: "split", forkAt: null }, "a", "b")).toBe("a ve b farklı zincirlerde; ayrılık 64 bloktan derin");
    expect(splitText({ state: "unknown" }, "a", "b")).toBeNull();
  });
});

describe("the gate's two nodes", () => {
  const api = {
    getChallenge: vi.fn(async () => ({})),
  };

  async function renderWith(node, peer) {
    render(<App api={api} node={node} peer={peer} storage={window.localStorage} />);
    await act(async () => {});
    await act(async () => {});
  }

  it("shows one muted line when they agree", async () => {
    const main = chain(120);
    await renderWith(nodeOn("gate-north", main), nodeOn("gate-south", main));
    expect(await screen.findByText("gate-north ve gate-south aynı zincirde · blok 119")).toBeTruthy();
  });

  it("warns when they are on different branches", async () => {
    const main = chain(120);
    await renderWith(nodeOn("gate-north", main), nodeOn("gate-south", chain(121, "b", 115, main)));
    const warning = await screen.findByText("Düğümler farklı zincirlerde");
    expect(warning.closest("[role='alert']").textContent).toContain("blok 114 sonrasında ayrıldı");
  });
});
