// @vitest-environment jsdom
// PANEL-16: the network card. The API node's chip and last blocks, the mint blocks
// found on the club node and marked, and what it says when the node is down.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { mintTags, NetworkCard } from "../../apps/organizer-panel/src/chain/NetworkCard.jsx";

afterEach(cleanup);

const MINT = "ab".repeat(32);
const block = (height, time) => ({ height, hash: height.toString(16).padStart(64, "0"), time, tx_count: 2 });
const STATUS = {
  network: "regtest",
  node: "club",
  height: 118,
  tip: block(118).hash,
  peers: 3,
  mempool: 4,
  blocks: [block(118, 990), block(117, 900), block(116, 600)],
};

async function settle() {
  await act(async () => {});
  await act(async () => {});
}

describe("mintTags", () => {
  it("tags every minted event's transaction with its name", () => {
    expect(mintTags([{ name: "Bahar", mint_txid: MINT }, { name: "Taslak", mint_txid: null }])).toEqual({
      [MINT]: "Mint · Bahar",
    });
    expect(mintTags(undefined)).toEqual({});
  });
});

describe("NetworkCard", () => {
  it("shows the API node, its network, tip and peers, the mempool and the last blocks", async () => {
    const api = { getChainStatus: vi.fn(async () => STATUS) };
    render(<NetworkCard api={api} events={[]} pollMs={0} nowMs={1000 * 1000} />);
    await settle();
    expect(document.querySelector(".ct-node").textContent).toContain("API düğümü: club");
    expect(screen.getByText("Regtest")).toBeTruthy();
    expect(screen.getByText("118", { selector: "code" })).toBeTruthy();
    const strip = screen.getByRole("list", { name: "club düğümünün son blokları" });
    const items = within(strip).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0].textContent).toContain("4 işlem bekliyor");
    expect(document.querySelector(".ct-blocks__item--marked")).toBeNull();
  });

  it("marks the block a mint landed in, as the club node reports it", async () => {
    const api = { getChainStatus: async () => STATUS };
    const nodeRest = { transaction: vi.fn(async (txid) => ({ txid, height: 116, blockhash: block(116).hash })) };
    render(
      <NetworkCard
        api={api}
        events={[{ name: "Bahar Şenliği", mint_txid: MINT }]}
        nodeRest={nodeRest}
        pollMs={0}
        nowMs={1000 * 1000}
      />,
    );
    await settle();
    expect(nodeRest.transaction).toHaveBeenCalledWith(MINT);
    const marked = document.querySelector(".ct-blocks__item--marked");
    expect(marked.textContent).toContain("116");
    expect(marked.textContent).toContain("Mint · Bahar Şenliği");
  });

  it("leaves a mint unmarked while its node does not know it", async () => {
    const api = { getChainStatus: async () => STATUS };
    const nodeRest = { transaction: vi.fn(async () => Promise.reject(new Error("404"))) };
    render(<NetworkCard api={api} events={[{ name: "B", mint_txid: MINT }]} nodeRest={nodeRest} pollMs={0} />);
    await settle();
    expect(document.querySelector(".ct-blocks__item--marked")).toBeNull();
  });

  it("says the chain could not be read when the API's node is down", async () => {
    const api = { getChainStatus: async () => Promise.reject(new Error("502")) };
    render(<NetworkCard api={api} events={[]} pollMs={0} />);
    await settle();
    expect(screen.getByText("Zincir okunamadı")).toBeTruthy();
    expect(document.querySelector(".ct-node--down").textContent).toContain("Düğüm yanıt vermiyor");
  });

  it("follows the mock chain, which grows a block with each mint", async () => {
    const api = createMockApi();
    const before = await api.getChainStatus();
    expect(before).toMatchObject({ network: "mock", node: "mock", peers: 0, mempool: 0 });
    expect(before.blocks).toHaveLength(8);
    expect(before.blocks[0].height).toBe(before.height);
    render(<NetworkCard api={api} events={[]} pollMs={0} />);
    await settle();
    expect(screen.getByText("Test zinciri")).toBeTruthy();
  });
});
