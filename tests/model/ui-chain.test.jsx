// @vitest-environment jsdom
// MODEL-16: the chain pieces of packages/ui. How hashes, confirmations, ages and
// networks read; the node REST client against a fake node; the meter, txid, block
// strip and node chip in the DOM, with axe on each.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { createHash, webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BlockStrip,
  Button,
  ConfirmationMeter,
  FINAL_CONFIRMATIONS,
  NodeError,
  NodeStatus,
  TxId,
  confirmationState,
  confirmationsAt,
  createNodeRest,
  formatAge,
  formatNumber,
  formatSats,
  checkHeaders,
  headerBytes,
  headerHash,
  meetsTarget,
  merkleBranch,
  merkleLevels,
  merkleRoot,
  networkLabel,
  p2wshScriptHex,
  proveInclusion,
  rootFromBranch,
  shortHash,
  targetFromBits,
  usePolled,
} from "../../packages/ui/src/index.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function violations(root = document.body) {
  const result = await axe.run(root, {
    runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`);
}

const TXID = "5180d6ea" + "0".repeat(48) + "3a0997b3";

describe("format", () => {
  it("shortens a txid to its first and last eight characters and keeps the vout", () => {
    expect(shortHash(TXID)).toBe("5180d6ea…3a0997b3");
    expect(shortHash(`${TXID}:2`)).toBe("5180d6ea…3a0997b3:2");
    expect(shortHash("abcd")).toBe("abcd");
    expect(shortHash(undefined)).toBe("");
  });

  it("names every confirmation state and calls six final", () => {
    expect(FINAL_CONFIRMATIONS).toBe(6);
    expect(confirmationState(null)).toEqual({ state: "unknown", label: "Zincir okunmadı" });
    expect(confirmationState(0).state).toBe("pending");
    expect(confirmationState(3)).toEqual({ state: "confirming", label: "3/6 onay" });
    expect(confirmationState(6).state).toBe("final");
    expect(confirmationState(9).label).toBe("9 onay · kesin");
  });

  it("counts confirmations from the block height and the tip", () => {
    expect(confirmationsAt(116, 118)).toBe(3);
    expect(confirmationsAt(118, 118)).toBe(1);
    expect(confirmationsAt(null, 118)).toBe(0);
    expect(confirmationsAt(120, 118)).toBe(0);
  });

  it("writes ages, numbers, sats and networks in Turkish", () => {
    const now = 1_000_000 * 1000;
    expect(formatAge(1_000_000 - 40, now)).toBe("40 sn");
    expect(formatAge(1_000_000 - 600, now)).toBe("10 dk");
    expect(formatAge(1_000_000 - 7200, now)).toBe("2 sa");
    expect(formatAge(1_000_000 - 3 * 86400, now)).toBe("3 gün");
    expect(formatAge(1_000_000 + 30, now)).toBe("0 sn");
    expect(formatNumber(1234567)).toBe("1.234.567");
    expect(formatNumber(undefined)).toBe("—");
    expect(formatSats(1000)).toBe("1.000 sat");
    expect(networkLabel("regtest")).toBe("Regtest");
    expect(networkLabel("mock")).toBe("Test zinciri");
    expect(networkLabel("elsewhere")).toBe("elsewhere");
    expect(networkLabel(undefined)).toBe("Bilinmeyen ağ");
  });
});

/** A node that answers REST paths from a table; anything else is a 404. */
function fakeNode(routes) {
  const calls = [];
  const fetch = vi.fn(async (url) => {
    calls.push(url);
    const path = url.replace(/^.*\/rest\//, "");
    if (!(path in routes)) return { ok: false, status: 404, json: async () => ({}) };
    const body = routes[path];
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body };
  });
  return { fetch, calls };
}

describe("createNodeRest", () => {
  it("reads the network and tip from chaininfo", async () => {
    const { fetch, calls } = fakeNode({ "chaininfo.json": { chain: "regtest", blocks: 118, bestblockhash: "tip" } });
    const node = createNodeRest({ baseUrl: "/node/rest/", fetch });
    expect(await node.chainInfo()).toEqual({ network: "regtest", height: 118, tip: "tip", headers: 118, tipTime: null });
    expect(calls).toEqual(["/node/rest/chaininfo.json"]);
  });

  it("reads the known headers and the tip's time when the node gives them", async () => {
    const { fetch } = fakeNode({
      "chaininfo.json": { chain: "signet", blocks: 100, headers: 120, bestblockhash: "tip", time: 1_700_000_000 },
    });
    const info = await createNodeRest({ baseUrl: "/node/rest", fetch }).chainInfo();
    expect(info).toMatchObject({ height: 100, headers: 120, tipTime: 1_700_000_000 });
  });

  it("walks the headers forward from n-1 below the tip and lists them newest first", async () => {
    const { fetch } = fakeNode({
      "chaininfo.json": { chain: "regtest", blocks: 118, bestblockhash: "h118" },
      "blockhashbyheight/116.json": { blockhash: "h116" },
      "headers/h116.json?count=3": [
        { height: 116, hash: "h116", time: 10, nTx: 2 },
        { height: 117, hash: "h117", time: 20, nTx: 1 },
        { height: 118, hash: "h118", time: 30, nTx: 1 },
      ],
    });
    const blocks = await createNodeRest({ fetch }).recentBlocks(3);
    expect(blocks.map((b) => b.height)).toEqual([118, 117, 116]);
    expect(blocks[2]).toEqual({ height: 116, hash: "h116", time: 10, tx_count: 2 });
  });

  it("finds the block of a transaction", async () => {
    const { fetch } = fakeNode({
      [`tx/${TXID}.json`]: { txid: TXID, blockhash: "h116", vout: [] },
      "headers/h116.json?count=1": [{ height: 116, hash: "h116" }],
    });
    expect(await createNodeRest({ fetch }).transaction(TXID)).toEqual({
      txid: TXID,
      blockhash: "h116",
      height: 116,
      vout: [],
    });
  });

  it("reads an unspent output with its script, value and confirmations", async () => {
    const { fetch } = fakeNode({
      [`getutxos/checkmempool/${TXID}-2.json`]: {
        chainHeight: 118,
        utxos: [{ height: 116, value: 0.00001, scriptPubKey: { hex: "0020ab" } }],
      },
    });
    expect(await createNodeRest({ fetch }).output(`${TXID}:2`)).toEqual({
      unspent: true,
      tip: 118,
      height: 116,
      confirmations: 3,
      scriptHex: "0020ab",
      valueSats: 1000,
    });
  });

  it("says an output in the mempool has no confirmations and a spent one is gone", async () => {
    const { fetch } = fakeNode({
      [`getutxos/checkmempool/${TXID}-0.json`]: {
        chainHeight: 118,
        utxos: [{ height: 2147483647, value: 0.0001, scriptPubKey: { hex: "00" } }],
      },
      [`getutxos/checkmempool/${TXID}-1.json`]: { chainHeight: 118, utxos: [] },
    });
    const node = createNodeRest({ fetch });
    expect(await node.output(`${TXID}:0`)).toMatchObject({ unspent: true, height: null, confirmations: 0 });
    expect(await node.output(`${TXID}:1`)).toEqual({ unspent: false, tip: 118 });
  });

  it("turns a refused connection, an error status and bad JSON into NodeError", async () => {
    const down = createNodeRest({ fetch: fakeNode({ "chaininfo.json": new TypeError("refused") }).fetch });
    await expect(down.chainInfo()).rejects.toThrow(NodeError);
    const missing = createNodeRest({ fetch: fakeNode({}).fetch });
    await expect(missing.chainInfo()).rejects.toMatchObject({ name: "NodeError", status: 404 });
    const garbled = createNodeRest({
      fetch: async () => ({ ok: true, status: 200, json: async () => JSON.parse("<html>") }),
    });
    await expect(garbled.chainInfo()).rejects.toThrow(/not JSON/);
  });

  it("gives up on a node that does not answer in time", async () => {
    const hanging = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const node = createNodeRest({ fetch: hanging, timeoutMs: 10 });
    await expect(node.chainInfo()).rejects.toThrow(/unreachable/);
  });
});

describe("p2wshScriptHex", () => {
  it("is 0020 followed by the sha256 of the witness script", async () => {
    if (!globalThis.crypto?.subtle) vi.stubGlobal("crypto", webcrypto);
    const script = "21" + "02".padEnd(66, "a") + "ac";
    const expected = "0020" + createHash("sha256").update(Buffer.from(script, "hex")).digest("hex");
    expect(await p2wshScriptHex(script)).toBe(expected);
  });
});

describe("ConfirmationMeter", () => {
  it("fills one cell per confirmation up to six and says the state in words", async () => {
    const { container } = render(
      <>
        <ConfirmationMeter confirmations={3} />
        <ConfirmationMeter confirmations={9} />
        <ConfirmationMeter confirmations={null} />
      </>,
    );
    const [three, nine, unknown] = container.querySelectorAll(".ct-confirm");
    const filled = (meter) => meter.querySelectorAll(".ct-confirm__cell[data-filled]").length;
    expect(filled(three)).toBe(3);
    expect(filled(nine)).toBe(6);
    expect(filled(unknown)).toBe(0);
    expect(three.dataset.state).toBe("confirming");
    expect(nine.dataset.state).toBe("final");
    expect(three.textContent).toBe("3/6 onay");
    expect(three.querySelector(".ct-confirm__cells").getAttribute("aria-hidden")).toBe("true");
    expect(await violations()).toEqual([]);
  });

  it("takes a label of its own", () => {
    render(<ConfirmationMeter confirmations={1} label="Bilet 1 blok derinde" />);
    expect(screen.getByText("Bilet 1 blok derinde")).toBeTruthy();
  });
});

describe("TxId", () => {
  it("shows the short hash, names the full one and copies it", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<TxId value={`${TXID}:2`} label="Bilet çıktısı" />);
    expect(screen.getByText("5180d6ea…3a0997b3:2")).toBeTruthy();
    expect(screen.getByText(`Bilet çıktısı ${TXID}:2`)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Bilet çıktısı kimliğini kopyala" });
    await act(async () => fireEvent.click(button));
    expect(writeText).toHaveBeenCalledWith(`${TXID}:2`);
    expect(screen.getByRole("button", { name: "Kopyalandı" })).toBeTruthy();
    act(() => vi.advanceTimersByTime(1600));
    expect(screen.getByRole("button", { name: "Bilet çıktısı kimliğini kopyala" })).toBeTruthy();
    vi.useRealTimers();
    expect(await violations()).toEqual([]);
  });

  it("links to an explorer when given one and renders nothing without a value", async () => {
    const { container } = render(
      <>
        <TxId value={TXID} href={`https://example.test/tx/${TXID}`} copy={false} />
        <TxId value="" />
      </>,
    );
    const link = screen.getByRole("link", { name: `İşlem ${TXID}` });
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("title")).toBe(TXID);
    expect(container.querySelectorAll(".ct-txid")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
    expect(await violations()).toEqual([]);
  });
});

describe("BlockStrip", () => {
  const blocks = [
    { height: 118, hash: "h118", time: 960, tx_count: 1 },
    { height: 117, hash: "h117", time: 400, tx_count: 1 },
    { height: 116, hash: "h116", time: 0, tx_count: 2 },
  ];

  it("lists the mempool first, then blocks newest first, with the marked one tagged", async () => {
    render(<BlockStrip blocks={blocks} mempool={3} marks={{ 116: "Mint" }} nowMs={1000 * 1000} />);
    const list = screen.getByRole("list", { name: "Son bloklar" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0].textContent).toContain("Mempool");
    expect(items[0].textContent).toContain("3 işlem bekliyor");
    expect(items[1].textContent).toContain("Blok 118");
    expect(items[1].textContent).toContain("40 sn önce");
    expect(items[3].classList.contains("ct-blocks__item--marked")).toBe(true);
    expect(items[3].textContent).toContain("Mint");
    expect(items[2].classList.contains("ct-blocks__item--marked")).toBe(false);
    expect(await violations()).toEqual([]);
  });

  it("leaves the mempool out when it is not known", () => {
    render(<BlockStrip blocks={blocks} label="Kulüp düğümünün blokları" />);
    expect(within(screen.getByRole("list", { name: "Kulüp düğümünün blokları" })).getAllByRole("listitem")).toHaveLength(3);
  });
});

describe("NodeStatus", () => {
  it("shows the node, network, height and peers when it answers", async () => {
    const { container } = render(
      <NodeStatus status={{ node: "gate-north", network: "regtest", height: 1180, peers: 3 }} title="Kapı düğümü" />,
    );
    const chip = container.querySelector(".ct-node");
    expect(chip.classList.contains("ct-node--live")).toBe(true);
    expect(chip.textContent).toContain("Kapı düğümü: gate-north");
    expect(chip.textContent).toContain("Regtest");
    expect(chip.textContent).toContain("Blok 1.180");
    expect(chip.textContent).toContain("3 eş");
    expect(await violations()).toEqual([]);
  });

  it("says when the node does not answer, and that it is connecting before the first answer", () => {
    const { container, rerender } = render(<NodeStatus status={null} />);
    expect(container.textContent).toContain("Bağlanıyor");
    rerender(<NodeStatus status={{ node: "club", network: "regtest", height: 1 }} error="Düğüm yanıt vermiyor" />);
    const chip = container.querySelector(".ct-node");
    expect(chip.classList.contains("ct-node--down")).toBe(true);
    expect(chip.textContent).toContain("Düğüm yanıt vermiyor");
    expect(chip.textContent).not.toContain("Blok");
  });
});

describe("usePolled", () => {
  function Probe({ load, interval }) {
    const { data, error, loading, refresh } = usePolled(load, interval);
    return (
      <div>
        <p>{loading ? "yükleniyor" : `veri ${data ?? "yok"}`}</p>
        <p>{error ? `hata ${error.message}` : "hata yok"}</p>
        <Button onClick={refresh}>Yenile</Button>
      </div>
    );
  }

  it("loads at once, again every interval, and keeps the last value when a read fails", async () => {
    vi.useFakeTimers();
    let n = 0;
    const load = vi.fn(async () => {
      n += 1;
      if (n === 3) throw new Error("düğüm yok");
      return n;
    });
    render(<Probe load={load} interval={1000} />);
    expect(screen.getByText("yükleniyor")).toBeTruthy();
    await act(async () => {});
    expect(screen.getByText("veri 1")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(screen.getByText("veri 2")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(screen.getByText("veri 2")).toBeTruthy();
    expect(screen.getByText("hata düğüm yok")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yenile" })));
    expect(screen.getByText("veri 4")).toBeTruthy();
    expect(screen.getByText("hata yok")).toBeTruthy();
  });

  it("loads once when there is no interval and stops when unmounted", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => "x");
    const { unmount } = render(<Probe load={load} interval={0} />);
    await act(async () => vi.advanceTimersByTime(5000));
    expect(load).toHaveBeenCalledTimes(1);
    unmount();
    const polled = vi.fn(async () => "y");
    const second = render(<Probe load={polled} interval={500} />);
    await act(async () => {});
    second.unmount();
    await act(async () => vi.advanceTimersByTime(5000));
    expect(polled).toHaveBeenCalledTimes(1);
  });
});

// MODEL-18: a block's transactions, its Merkle root and a txid's path to it.
describe("merkle", () => {
  // Mainnet block 100000: four transactions and the root its header carries.
  const block100000 = {
    txids: [
      "8c14f0db3df150123e6f3dbbf30f8b955a8249b62ac1d1ff16284aefa3d06d87",
      "fff2525b8931402dd09222c50775608f75787bd2b87e56995a7bdd30f79702c4",
      "6359f0868171b1d194cbee1af2f16ea598ae8fad666d9b012c8ed2b79a236ec4",
      "e9a66845e05d5abc0ad04ec80f774a7e585c6e8db975962d069a522137b80c1d",
    ],
    root: "f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766",
  };
  const genesis = "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b";

  it("recomputes the header's root from the txids, also for a block of one", async () => {
    if (!globalThis.crypto?.subtle) vi.stubGlobal("crypto", webcrypto);
    expect(await merkleRoot(block100000.txids)).toBe(block100000.root);
    expect(await merkleRoot([genesis])).toBe(genesis);
  });

  it("pairs the last txid of an odd level with itself", async () => {
    const three = block100000.txids.slice(0, 3);
    const withCopy = [...three, three[2]];
    expect(await merkleRoot(three)).toBe(await merkleRoot(withCopy));
  });

  it("reaches the same root from every txid's own branch", async () => {
    for (let i = 0; i < 4; i += 1) {
      const branch = await merkleBranch(block100000.txids, i);
      expect(branch).toHaveLength(2);
      expect(await rootFromBranch(block100000.txids[i], i, branch)).toBe(block100000.root);
    }
    // A branch used from the wrong position does not reach it.
    const branch = await merkleBranch(block100000.txids, 1);
    expect(await rootFromBranch(block100000.txids[1], 0, branch)).not.toBe(block100000.root);
  });

  it("proves a txid included, absent, or the block not holding together", async () => {
    const { txids, root } = block100000;
    expect(await proveInclusion({ txid: txids[2], txids, root })).toEqual({
      state: "included",
      index: 2,
      depth: 2,
      txCount: 4,
      root,
    });
    expect((await proveInclusion({ txid: genesis, txids, root })).state).toBe("absent");
    const bad = await proveInclusion({ txid: txids[2], txids: [...txids].reverse(), root });
    expect(bad.state).toBe("mismatch");
    expect(bad.root).not.toBe(root);
  });

  it("refuses an empty block, a non-txid and an index outside the block", async () => {
    await expect(merkleRoot([])).rejects.toThrow();
    await expect(merkleRoot(["zz"])).rejects.toThrow();
    await expect(merkleBranch(block100000.txids, 4)).rejects.toThrow();
  });

  it("reads a block by height or hash from the node", async () => {
    const node = fakeNode({
      "blockhashbyheight/108.json": { blockhash: "h108" },
      "block/notxdetails/h108.json": {
        height: 108,
        hash: "h108",
        time: 1700,
        merkleroot: "r",
        tx: ["a", "b"],
        previousblockhash: "h107",
        version: 536870912,
        bits: "207fffff",
        nonce: 3,
      },
    });
    const rest = createNodeRest({ baseUrl: "/node/rest", fetch: node.fetch });
    const expected = {
      height: 108,
      hash: "h108",
      time: 1700,
      merkleroot: "r",
      txids: ["a", "b"],
      previous: "h107",
      version: 536870912,
      bits: "207fffff",
      nonce: 3,
    };
    expect(await rest.block(108)).toEqual(expected);
    expect(await rest.block("h108")).toEqual(expected);
    expect(node.calls.filter((url) => url.includes("blockhashbyheight"))).toHaveLength(1);
  });
});

describe("BlockStrip with onSelect", () => {
  const blocks = [
    { height: 118, hash: "h118", time: 960, tx_count: 1 },
    { height: 117, hash: "h117", time: 400, tx_count: 3 },
  ];

  it("makes every block a button, pressed when selected, and hands back the block", async () => {
    const onSelect = vi.fn();
    render(<BlockStrip blocks={blocks} marks={{ 117: "Mint" }} onSelect={onSelect} selected={117} nowMs={1e6} />);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute("aria-pressed")).toBe("false");
    expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
    expect(buttons[1].closest("li").classList.contains("ct-blocks__item--selected")).toBe(true);
    fireEvent.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith(blocks[0]);
    expect(await violations()).toEqual([]);
  });

  it("has no buttons without onSelect", () => {
    render(<BlockStrip blocks={blocks} selected={117} />);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

// MODEL-19: mainnet headers as test vectors: the genesis block and block 100000
// (whose Merkle root the merkle tests above recompute), then a real regtest
// pair from the localnet.
const GENESIS = {
  height: 0,
  hash: "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f",
  version: 1,
  previous: null,
  merkleroot: "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b",
  time: 1231006505,
  bits: "1d00ffff",
  nonce: 2083236893,
};
const BLOCK_100000 = {
  height: 100000,
  hash: "000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506",
  version: 1,
  previous: "000000000002d01c1fccc21636b607dfd930d31d01c3a62104612a1719011250",
  merkleroot: "f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766",
  time: 1293623863,
  bits: "1b04864c",
  nonce: 274148111,
};
const REGTEST = [
  {
    height: 110,
    hash: "593a1b91907a5ead17ea0ae1a91a1449aedda28da4271631fdd3720e69d8cb93",
    version: 536870912,
    previous: "18bca72447ebae37af7a82807cfd59ac07d8634c395c2bd2c41958c24bba3442",
    merkleroot: "04077cf2893ae633e63c0d30a4e10037e86d786b180bd2f83f696f3e6fcbfe93",
    time: 1796746192,
    bits: "207fffff",
    nonce: 2,
  },
  {
    height: 111,
    hash: "5215247bd433ce8ddde82b40f3c272832fedbdb7c76e814aa3063362afd6c4ac",
    version: 536870912,
    previous: "593a1b91907a5ead17ea0ae1a91a1449aedda28da4271631fdd3720e69d8cb93",
    merkleroot: "fd1730340660dda13571d41e56aebd138e385f3836fe530ee9371aff2fc78404",
    time: 1796746202,
    bits: "207fffff",
    nonce: 1,
  },
];

describe("block headers", () => {
  it("hashes 80 header bytes to the block hash", async () => {
    expect(headerBytes(GENESIS)).toHaveLength(80);
    expect(await headerHash(GENESIS)).toBe(GENESIS.hash);
    expect(await headerHash(BLOCK_100000)).toBe(BLOCK_100000.hash);
    expect(await headerHash(REGTEST[0])).toBe(REGTEST[0].hash);
    expect(await headerHash({ ...GENESIS, nonce: GENESIS.nonce + 1 })).not.toBe(GENESIS.hash);
  });

  it("reads the target from the compact bits", () => {
    expect(targetFromBits("1d00ffff")).toBe(0xffffn << 208n);
    expect(targetFromBits("207fffff").toString(16)).toBe("7fffff" + "0".repeat(58));
    expect(targetFromBits(0x03123456)).toBe(0x123456n);
    expect(targetFromBits(0x01123456)).toBe(0x12n);
    // A sign bit or an empty mantissa is no target at all.
    expect(targetFromBits(0x04923456)).toBe(0n);
    expect(targetFromBits(0x1d000000)).toBe(0n);
    expect(() => targetFromBits("xyz")).toThrow();
  });

  it("checks the hash against its target", () => {
    expect(meetsTarget(GENESIS.hash, GENESIS.bits)).toBe(true);
    expect(meetsTarget(BLOCK_100000.hash, BLOCK_100000.bits)).toBe(true);
    // Genesis meets the easy regtest target, but no hash meets a harder one than its own.
    expect(meetsTarget(GENESIS.hash, "207fffff")).toBe(true);
    expect(meetsTarget(REGTEST[0].hash, "1d00ffff")).toBe(false);
    expect(meetsTarget(GENESIS.hash, 0x1d000000)).toBe(false);
  });

  it("accepts a linked run of valid headers and names where a bad one fails", async () => {
    expect(await checkHeaders(REGTEST)).toEqual({ state: "valid", count: 2, failedAt: null });
    expect(await checkHeaders([GENESIS])).toEqual({ state: "valid", count: 1, failedAt: null });
    const relinked = [REGTEST[0], { ...REGTEST[1], previous: GENESIS.hash }];
    expect(await checkHeaders(relinked)).toMatchObject({ state: "broken-link", failedAt: 111 });
    const edited = [REGTEST[0], { ...REGTEST[1], merkleroot: BLOCK_100000.merkleroot }];
    expect(await checkHeaders(edited)).toMatchObject({ state: "bad-hash", failedAt: 111 });
    // Right hash, but the claimed target is harder than the work done.
    const unworked = [{ ...REGTEST[0], bits: "1d00ffff" }];
    expect(await checkHeaders(unworked)).toMatchObject({ state: "bad-hash", failedAt: 110 });
    await expect(checkHeaders([])).rejects.toThrow();
  });

  it("reports missing work for a header whose own fields claim a target it misses", async () => {
    // Build a header whose hash is right for its fields but misses a hard target.
    const header = { ...REGTEST[0], bits: "1d00ffff" };
    const hash = await headerHash(header);
    expect(await checkHeaders([{ ...header, hash }])).toMatchObject({ state: "bad-work", failedAt: 110 });
  });

  it("reads headers upward from a height, lowest first", async () => {
    const node = fakeNode({
      "blockhashbyheight/110.json": { blockhash: REGTEST[0].hash },
      [`headers/${REGTEST[0].hash}.json?count=2`]: REGTEST.map((h) => ({
        ...h,
        previous: undefined,
        previousblockhash: h.previous,
        nTx: 1,
      })).reverse(),
    });
    const rest = createNodeRest({ baseUrl: "/node/rest", fetch: node.fetch });
    const read = await rest.headers(110, 2);
    expect(read).toEqual(REGTEST);
    expect(await checkHeaders(read)).toMatchObject({ state: "valid" });
  });
});

// MODEL-21: the node's mempool, highest fee rate first.
describe("mempool", () => {
  it("reads the mempool and orders it the way a miner fills a block", async () => {
    const node = fakeNode({
      "mempool/contents.json": {
        ["aa".repeat(32)]: { vsize: 141, time: 1700, fees: { base: 0.0000282 }, depends: [] },
        ["bb".repeat(32)]: { vsize: 200, time: 1690, fees: { base: 0.00002 }, depends: [] },
        ["cc".repeat(32)]: { vsize: 100, time: 1680, fees: { base: 0.00002 }, depends: ["aa".repeat(32)] },
      },
    });
    const rest = createNodeRest({ baseUrl: "/node/rest", fetch: node.fetch });
    const pool = await rest.mempool();
    expect(pool.map((tx) => tx.txid.slice(0, 2))).toEqual(["cc", "aa", "bb"]);
    expect(pool[1]).toEqual({ txid: "aa".repeat(32), vsize: 141, feeSats: 2820, feeRate: 20, time: 1700, depends: [] });
    expect(pool[0].depends).toEqual(["aa".repeat(32)]);
    expect(pool[2].feeRate).toBe(10);
  });

  it("is empty for an empty mempool and a NodeError when the node is down", async () => {
    const empty = createNodeRest({ baseUrl: "/node/rest", fetch: fakeNode({ "mempool/contents.json": {} }).fetch });
    expect(await empty.mempool()).toEqual([]);
    const down = createNodeRest({ baseUrl: "/node/rest", fetch: fakeNode({}).fetch });
    await expect(down.mempool()).rejects.toBeInstanceOf(NodeError);
  });
});

// MODEL-22: every level of the tree, for drawing it.
describe("merkleLevels", () => {
  it("runs from the txids up to the root merkleRoot gives", async () => {
    const txids = ["01".repeat(32), "02".repeat(32), "03".repeat(32)];
    const levels = await merkleLevels(txids);
    expect(levels.map((l) => l.length)).toEqual([3, 2, 1]);
    expect(levels[0]).toEqual(txids);
    expect(levels[2][0]).toBe(await merkleRoot(txids));
    // The lone third hash is paired with itself one level up.
    expect(levels[1][1]).toBe(await rootFromBranch(txids[2], 0, [txids[2]]));
    expect(await merkleLevels([txids[0]])).toEqual([[txids[0]]]);
    await expect(merkleLevels([])).rejects.toThrow();
  });
});
