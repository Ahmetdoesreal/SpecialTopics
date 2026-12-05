// @vitest-environment jsdom
// GATE-16: the gate warns when its own node may answer from an old chain: still
// fetching blocks, or its newest block is old.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/gate-scanner/src/App.jsx";
import { STALE_TIP_MS, nodeHealth } from "../../apps/gate-scanner/src/chain/nodeHealth.js";

afterEach(cleanup);

const NOW = 1_700_000_000_000;
const info = (extra) => ({ network: "regtest", height: 118, tip: "t", headers: 118, tipTime: NOW / 1000 - 60, ...extra });

describe("nodeHealth", () => {
  it("is ok for a node at its headers with a recent tip", () => {
    expect(nodeHealth(info(), NOW)).toEqual({ state: "ok" });
    expect(nodeHealth(info({ tipTime: null }), NOW)).toEqual({ state: "ok" });
    expect(nodeHealth(null, NOW)).toBeNull();
  });

  it("says a node still fetching blocks is syncing, with how far it got", () => {
    const health = nodeHealth(info({ height: 100, headers: 120 }), NOW);
    expect(health.state).toBe("syncing");
    expect(health.text).toContain("Blok 100 / 120");
  });

  it("says a node whose tip is older than the limit may be behind", () => {
    const old = info({ tipTime: (NOW - STALE_TIP_MS - 15 * 60_000) / 1000 });
    const health = nodeHealth(old, NOW);
    expect(health.state).toBe("stale");
    expect(health.title).toBe("Kapı düğümü geride olabilir");
    expect(health.text).toContain("Son blok 75 dk önce");
    expect(nodeHealth(old, NOW, 2 * STALE_TIP_MS).state).toBe("ok");
  });
});

describe("the gate header", () => {
  async function renderWith(chainInfo) {
    const node = { name: "gate-north", rest: { chainInfo: vi.fn(chainInfo), output: vi.fn() } };
    const api = { createChallenge: vi.fn(() => new Promise(() => {})), verify: vi.fn() };
    const storage = { getItem: () => null, setItem: () => {} };
    render(<App api={api} storage={storage} node={node} now={() => NOW} />);
    await act(async () => {});
    await act(async () => {});
  }

  it("warns under the node chip when the node is behind", async () => {
    await renderWith(async () => info({ tipTime: (NOW - 2 * STALE_TIP_MS) / 1000 }));
    const warning = document.querySelector(".gate__header .gate__node-health");
    expect(warning.getAttribute("role")).toBe("alert");
    expect(warning.textContent).toContain("Kapı düğümü geride olabilir");
  });

  it("says nothing more when the node is current", async () => {
    await renderWith(async () => info());
    expect(document.querySelector(".gate__header .ct-node").textContent).toContain("gate-north");
    expect(document.querySelector(".gate__node-health")).toBeNull();
  });
});
