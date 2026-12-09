// @vitest-environment jsdom
// PANEL-16: the network card. The API node's chip and last blocks, the mint blocks
// found on the club node and marked, and what it says when the node is down.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { headerHash, merkleLevels, merkleRoot } from "../../packages/ui/src/index.js";
import { MerkleTree, TREE_MAX_LEAVES, pathOf } from "../../apps/organizer-panel/src/chain/MerkleTree.jsx";
import { formatFeeRate, MempoolList } from "../../apps/organizer-panel/src/chain/MempoolList.jsx";
import { BRANCH_TEXT, ChainForks, sideBranches } from "../../apps/organizer-panel/src/chain/ChainForks.jsx";
import { BlockDetail, headerWork, readBlock, txTag, workText } from "../../apps/organizer-panel/src/chain/BlockDetail.jsx";
import { mintTags, NetworkCard } from "../../apps/organizer-panel/src/chain/NetworkCard.jsx";
import { consensus, PeerConsensus } from "../../apps/organizer-panel/src/chain/PeerConsensus.jsx";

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

// PANEL-17: the network's agreement on the tip, from the API node's peer list.
const peer = (name, height, extra = {}) => ({
  name,
  address: `127.0.0.1:${name.length}`,
  agent: `/Satoshi:29.0.0(${name})/`,
  height,
  inbound: false,
  ping_ms: 2,
  ...extra,
});

describe("consensus", () => {
  it("counts each node once and says how far behind the API node it is", () => {
    const { nodes, agreeing } = consensus({
      ...STATUS,
      peer_tips: [
        peer("gate-north", 118),
        peer("gate-north", 117, { inbound: true }),
        peer("campus", 116),
        peer("gate-south", -1, { ping_ms: null }),
      ],
    });
    expect(nodes.map((n) => [n.name, n.height, n.lag])).toEqual([
      ["club", 118, 0],
      ["campus", 116, 2],
      ["gate-north", 118, 0],
      ["gate-south", -1, null],
    ]);
    expect(agreeing).toBe(2);
  });

  it("has nothing to say without a status or without peers", () => {
    expect(consensus(null)).toEqual({ nodes: [], agreeing: 0 });
    expect(consensus(STATUS).nodes).toHaveLength(1);
  });
});

describe("PeerConsensus", () => {
  it("lists every node with its block and whether it agrees", () => {
    render(<PeerConsensus status={{ ...STATUS, peer_tips: [peer("gate-north", 118), peer("campus", 115)] }} />);
    const region = screen.getByRole("region", { name: "Ağ uzlaşısı" });
    expect(region.textContent).toContain("2/3 düğüm aynı blokta · 118");
    const rows = within(region).getAllByRole("listitem");
    expect(rows.map((r) => r.dataset.state)).toEqual(["agree", "behind", "agree"]);
    expect(rows[0].textContent).toContain("API düğümü");
    expect(rows[1].textContent).toContain("3 blok geride");
  });

  it("is left out when the node has no peers (the mock chain)", () => {
    const { container } = render(<PeerConsensus status={STATUS} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows in the network card under the node chip", async () => {
    const api = { getChainStatus: async () => ({ ...STATUS, peer_tips: [peer("campus", 118)] }) };
    render(<NetworkCard api={api} events={[]} pollMs={0} nowMs={1000 * 1000} />);
    await settle();
    expect(screen.getByRole("region", { name: "Ağ uzlaşısı" }).textContent).toContain("2/2");
  });
});

// PANEL-18: a block opened from the strip, read from the club node.
describe("BlockDetail", () => {
  const COINBASE = "c0".repeat(32);

  async function nodeWith(txids, extra = {}) {
    const root = await merkleRoot(txids);
    return {
      transaction: vi.fn(async (txid) => ({ txid, height: 116, blockhash: block(116).hash })),
      block: vi.fn(async (height) => ({
        height,
        hash: block(height).hash,
        time: 600,
        merkleroot: root,
        txids,
        previous: block(height - 1).hash,
        ...extra,
      })),
    };
  }

  it("tags the coinbase and mints and checks the root it recomputes", async () => {
    expect(txTag(COINBASE, 0, {})).toBe("Coinbase · blok ödülü");
    expect(txTag(MINT, 1, { [MINT]: "Mint · Bahar" })).toBe("Mint · Bahar");
    expect(txTag(MINT, 1, {})).toBeNull();
    const good = await nodeWith([COINBASE, MINT]);
    expect((await readBlock(good, 116)).rootMatches).toBe(true);
    const forged = await nodeWith([COINBASE, MINT], { merkleroot: "00".repeat(32) });
    expect((await readBlock(forged, 116)).rootMatches).toBe(false);
  });

  it("opens a block from the strip with its transactions and closes it again", async () => {
    const api = { getChainStatus: async () => STATUS };
    const nodeRest = await nodeWith([COINBASE, MINT]);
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
    const strip = screen.getByRole("list", { name: "club düğümünün son blokları" });
    const buttons = within(strip).getAllByRole("button");
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[2]);
    await settle();
    expect(nodeRest.block).toHaveBeenCalledWith(116);
    const detail = screen.getByRole("region", { name: "Blok 116" });
    // The root is hashed with Web Crypto, which may take longer than a few ticks.
    expect((await within(detail).findByRole("status")).textContent).toBe(
      "Kök panelde 2 işlemden yeniden hesaplandı, başlıkla aynı",
    );
    // The fake node gives no header fields, so there is no proof-of-work line.
    expect(detail.querySelector(".panel__block-work")).toBeNull();
    const txs = within(within(detail).getByRole("list", { name: "Blok 116 işlemleri" })).getAllByRole("listitem");
    expect(txs[0].textContent).toContain("Coinbase · blok ödülü");
    expect(txs[1].textContent).toContain("Mint · Bahar Şenliği");
    expect(txs[1].dataset.tagged).toBe("true");
    expect(buttons[2].getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(detail).getByRole("button", { name: "Kapat" }));
    expect(screen.queryByRole("region", { name: "Blok 116" })).toBeNull();
  });

  // PANEL-19: a real regtest header (block 110 of a localnet run).
  const HEADER_110 = {
    height: 110,
    hash: "593a1b91907a5ead17ea0ae1a91a1449aedda28da4271631fdd3720e69d8cb93",
    time: 1796746192,
    merkleroot: "04077cf2893ae633e63c0d30a4e10037e86d786b180bd2f83f696f3e6fcbfe93",
    previous: "18bca72447ebae37af7a82807cfd59ac07d8634c395c2bd2c41958c24bba3442",
    version: 536870912,
    bits: "207fffff",
    nonce: 2,
  };

  it("re-hashes the header and checks its proof of work", async () => {
    expect(await headerWork(HEADER_110)).toBe("valid");
    expect(await headerWork({ ...HEADER_110, nonce: 3 })).toBe("bad-hash");
    expect(await headerWork({ ...HEADER_110, merkleroot: "zz" })).toBe("bad-hash");
    expect(await headerWork({ ...HEADER_110, version: undefined })).toBeNull();
    // A hash that is right for fields claiming a harder target than the work done.
    const hard = { ...HEADER_110, bits: "1d00ffff" };
    expect(await headerWork({ ...hard, hash: await headerHash(hard) })).toBe("bad-work");
    expect(workText("valid", HEADER_110)).toBe("Başlık panelde hashlendi: hash, 207fffff hedefinin altında · nonce 2");
    expect(workText("bad-hash", HEADER_110)).toBe("Başlık alanları bildirilen hash'e uymuyor");
    expect(workText("bad-work", HEADER_110)).toBe("Hash hedefin üstünde: iş kanıtı yok");
  });

  it("shows the proof-of-work line and the bits for a block with header fields", async () => {
    const nodeRest = {
      transaction: vi.fn(async () => ({ height: null })),
      block: vi.fn(async () => ({ ...HEADER_110, txids: [COINBASE] })),
    };
    render(<BlockDetail nodeRest={nodeRest} height={110} nowMs={HEADER_110.time * 1000} onClose={() => {}} />);
    const line = await screen.findByText(/Başlık panelde hashlendi/);
    expect(line.dataset.state).toBe("match");
    expect(screen.getByText("207fffff")).toBeTruthy();
  });

  it("says when the block cannot be read, and offers no buttons without a node", async () => {
    const api = { getChainStatus: async () => STATUS };
    const nodeRest = { transaction: vi.fn(async () => ({ height: null })), block: vi.fn(async () => Promise.reject(new Error("404"))) };
    render(<NetworkCard api={api} events={[]} nodeRest={nodeRest} pollMs={0} />);
    await settle();
    fireEvent.click(within(screen.getByRole("list", { name: "club düğümünün son blokları" })).getAllByRole("button")[0]);
    expect(await screen.findByText("Blok kulüp düğümünden okunamadı")).toBeTruthy();
    cleanup();
    render(<NetworkCard api={api} events={[]} pollMs={0} />);
    await settle();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

// PANEL-20: side branches from the API node's chain tips.
describe("ChainForks", () => {
  const ACTIVE = { height: 118, hash: block(118).hash, branch_length: 0, status: "active" };
  const FORK = { height: 116, hash: "f1".repeat(32), branch_length: 1, status: "valid-fork" };
  const BAD = { height: 117, hash: "ba".repeat(32), branch_length: 3, status: "invalid" };

  it("finds the side branches and where each split off", () => {
    expect(sideBranches(undefined)).toEqual([]);
    expect(sideBranches({ ...STATUS, chain_tips: [ACTIVE] })).toEqual([]);
    expect(sideBranches({ ...STATUS, chain_tips: [ACTIVE, FORK, BAD] })).toEqual([
      { ...FORK, splitAt: 115 },
      { ...BAD, splitAt: 114 },
    ]);
    expect(Object.keys(BRANCH_TEXT)).toEqual(["valid-fork", "valid-headers", "headers-only", "invalid"]);
  });

  it("says nothing for an older API, one line for a single chain", () => {
    const { container } = render(<ChainForks status={STATUS} />);
    expect(container.innerHTML).toBe("");
    cleanup();
    render(<ChainForks status={{ ...STATUS, chain_tips: [ACTIVE] }} />);
    expect(screen.getByText("Tek zincir: club düğümü başka bir dal görmedi")).toBeTruthy();
  });

  it("lists every side branch with its length, split block and status", () => {
    render(<ChainForks status={{ ...STATUS, chain_tips: [ACTIVE, FORK, BAD] }} />);
    const region = screen.getByRole("region", { name: "Zincir dalları" });
    expect(within(region).getByRole("status").textContent).toBe(
      "club düğümü 2 yan dal gördü · aktif zincirin ucu blok 118",
    );
    const items = within(region).getAllByRole("listitem");
    expect(items[0].textContent).toContain("1 bloklu dal · ayrıldığı blok 115");
    expect(items[0].textContent).toContain("doğrulandı, düğüm bu daldan ayrıldı");
    expect(items[1].dataset.status).toBe("invalid");
    expect(items[1].textContent).toContain("geçersiz, düğüm reddetti");
  });

  it("shows under the consensus row in the network card", async () => {
    const api = { getChainStatus: async () => ({ ...STATUS, chain_tips: [ACTIVE, FORK] }) };
    render(<NetworkCard api={api} events={[]} pollMs={0} />);
    expect(await screen.findByRole("region", { name: "Zincir dalları" })).toBeTruthy();
  });
});

// PANEL-22: the club node's mempool, listed from the network card.
describe("MempoolList", () => {
  const WAITING = [
    { txid: MINT, vsize: 300, feeSats: 600, feeRate: 2, time: 980, depends: [] },
    { txid: "ab".repeat(32), vsize: 141, feeSats: 141, feeRate: 1, time: 900, depends: [MINT] },
  ];

  it("formats a fee rate with one decimal", () => {
    expect(formatFeeRate(2)).toBe("2,0 sat/vB");
    expect(formatFeeRate(1.4142)).toBe("1,4 sat/vB");
  });

  it("lists waiting transactions with fee rate, size and age, mints tagged", async () => {
    const nodeRest = { mempool: vi.fn(async () => WAITING) };
    render(<MempoolList nodeRest={nodeRest} tags={{ [MINT]: "Mint · Bahar" }} pollMs={0} nowMs={1000 * 1000} />);
    await settle();
    const region = screen.getByRole("region", { name: "Bekleyen işlemler" });
    expect(region.textContent).toContain("2 işlem blok bekliyor");
    const items = within(region).getAllByRole("listitem");
    expect(items[0].dataset.tagged).toBe("true");
    expect(items[0].textContent).toContain("Mint · Bahar");
    expect(items[0].textContent).toContain("2,0 sat/vB");
    expect(items[0].textContent).toContain("600 sat ücret · 300 vB · 20 sn önce");
    expect(items[1].textContent).toContain("1 bekleyen işleme bağlı");
  });

  it("says when the mempool is empty or cannot be read", async () => {
    render(<MempoolList nodeRest={{ mempool: async () => [] }} pollMs={0} />);
    expect(await screen.findByText("Mempool boş: her işlem bir blokta")).toBeTruthy();
    cleanup();
    render(<MempoolList nodeRest={{ mempool: async () => Promise.reject(new Error("down")) }} pollMs={0} />);
    expect(await screen.findByText("Mempool kulüp düğümünden okunamadı")).toBeTruthy();
  });

  it("opens from the network card and reads the mempool only then", async () => {
    const api = { getChainStatus: async () => STATUS };
    const nodeRest = { transaction: vi.fn(async () => ({ height: null })), mempool: vi.fn(async () => WAITING) };
    render(<NetworkCard api={api} events={[]} nodeRest={nodeRest} pollMs={0} />);
    await settle();
    expect(nodeRest.mempool).not.toHaveBeenCalled();
    const toggle = screen.getByRole("button", { name: "Bekleyen işlemler (4)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    await settle();
    expect(nodeRest.mempool).toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Bekleyen işlemler" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bekleyen işlemleri gizle" }));
    expect(screen.queryByRole("region", { name: "Bekleyen işlemler" })).toBeNull();
  });
});

// PANEL-23: the block's Merkle tree with one transaction's path drawn in.
describe("MerkleTree", () => {
  const TXIDS = Array.from({ length: 5 }, (_, i) => String(i + 1).padStart(2, "0").repeat(32));

  it("finds the path and the siblings, pairing a lone hash with itself", async () => {
    const levels = await merkleLevels(TXIDS);
    expect(levels.map((l) => l.length)).toEqual([5, 3, 2, 1]);
    expect(pathOf(levels, 1)).toEqual([
      { at: 1, sibling: 0 },
      { at: 0, sibling: 1 },
      { at: 0, sibling: 1 },
      { at: 0, sibling: null },
    ]);
    // The fifth transaction is alone on its level and the next one up.
    expect(pathOf(levels, 4).slice(0, 2)).toEqual([
      { at: 4, sibling: 4 },
      { at: 2, sibling: 2 },
    ]);
  });

  it("draws every node, fills the path and outlines the siblings", async () => {
    const levels = await merkleLevels(TXIDS);
    const { container } = render(<MerkleTree levels={levels} index={1} label="Blok 116 Merkle ağacı" />);
    const figure = screen.getByRole("figure", { name: "Blok 116 Merkle ağacı" });
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toBe("5 işlem · işlem 2 köke 3 adımda bağlanır");
    expect(container.querySelectorAll(".panel__merkle-node")).toHaveLength(11);
    expect(container.querySelectorAll(".panel__merkle-node[data-role='path']")).toHaveLength(4);
    expect(container.querySelectorAll(".panel__merkle-node[data-role='sibling']")).toHaveLength(3);
    expect(container.querySelectorAll(".panel__merkle-edge[data-path='true']")).toHaveLength(3);
    expect(container.querySelector(".panel__merkle-node[data-role='path'] title").textContent).toBe(`İşlem 2: ${TXIDS[1]}`);
  });

  it("lists the path instead of drawing a block too wide for a tree", async () => {
    const many = Array.from({ length: TREE_MAX_LEAVES + 1 }, (_, i) => i.toString(16).padStart(64, "a"));
    const levels = await merkleLevels(many);
    const { container } = render(<MerkleTree levels={levels} index={3} label="Blok 9 Merkle ağacı" />);
    expect(container.querySelector("svg")).toBeNull();
    const steps = within(screen.getByRole("figure")).getAllByRole("listitem");
    expect(steps).toHaveLength(levels.length);
    expect(steps.at(-1).textContent).toBe(`Kök: ${levels.at(-1)[0]}`);
  });

  it("is drawn under the block's transactions and follows the chosen one", async () => {
    const txids = [COINBASE_TX, MINT, "ab".repeat(32)];
    const nodeRest = {
      transaction: vi.fn(async () => ({ height: null })),
      block: vi.fn(async (height) => ({ height, hash: "h", time: 0, merkleroot: await merkleRoot(txids), txids, previous: null })),
    };
    render(<BlockDetail nodeRest={nodeRest} height={116} tags={{ [MINT]: "Mint · Bahar" }} nowMs={0} onClose={() => {}} />);
    const figure = await screen.findByRole("figure", { name: "Blok 116 Merkle ağacı" });
    // The mint's path is drawn first.
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("işlem 2 köke");
    const buttons = screen.getAllByRole("button", { name: "Merkle yolu" });
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
    fireEvent.click(buttons[2]);
    expect(within(figure).getByRole("img").getAttribute("aria-label")).toContain("işlem 3 köke");
    expect(buttons[2].getAttribute("aria-pressed")).toBe("true");
  });
});

const COINBASE_TX = "c0".repeat(32);
