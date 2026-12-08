// @vitest-environment jsdom
// GATE-15: the gate checks an accepted ticket on its own node. checkOnChain's
// answers, the line under the verdict, and the whole scan with a fake node.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headerHash, meetsTarget, qrMatrix } from "../../packages/ui/src/index.js";
import { App, defaultPeer } from "../../apps/gate-scanner/src/App.jsx";
import {
  CHAIN_TEXT,
  agreement,
  checkOnChain,
  checkWithPeer,
  checkWork,
  peerText,
  workText,
} from "../../apps/gate-scanner/src/chain/chainCheck.js";
import {
  CHAIN_HOLD_MS,
  CHAIN_WAIT_MAX_MS,
  ChainLine,
  ResultScreen,
} from "../../apps/gate-scanner/src/checkin/ResultScreen.jsx";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const CHALLENGE = vectors.valid[0].challenge;
const RESPONSE = vectors.valid[0].response;
const SETTINGS = { eventId: CHALLENGE.event_id, gateId: CHALLENGE.gate_id };

const WITNESS = "63" + "21" + "02".padEnd(66, "c") + "ac" + "68";
const P2WSH = "0020" + createHash("sha256").update(Buffer.from(WITNESS, "hex")).digest("hex");
const unspentAt = (scriptHex) => async () => ({
  unspent: true,
  tip: 118,
  height: 116,
  confirmations: 3,
  scriptHex,
  valueSats: 1000,
});

describe("checkOnChain", () => {
  const ask = (output, witnessScriptHex = WITNESS) =>
    checkOnChain({ nodeRest: { output }, nodeName: "gate-north", outpoint: RESPONSE.outpoint, witnessScriptHex });

  it("verifies an unspent output locked to the ticket's witness script", async () => {
    const output = vi.fn(unspentAt(P2WSH));
    expect(await ask(output)).toEqual({ state: "verified", node: "gate-north", height: 116, confirmations: 3 });
    expect(output).toHaveBeenCalledWith(RESPONSE.outpoint);
  });

  it("says when the output locks to another script", async () => {
    expect((await ask(unspentAt("0020" + "00".repeat(32)))).state).toBe("mismatch");
  });

  it("can only say unspent without a witness script on the device", async () => {
    expect(await ask(unspentAt(P2WSH), null)).toMatchObject({ state: "unspent", height: 116 });
  });

  it("says when the output is spent or unknown, and when the node does not answer", async () => {
    expect(await ask(async () => ({ unspent: false, tip: 118 }))).toEqual({
      state: "missing",
      node: "gate-north",
      height: null,
      confirmations: null,
    });
    expect((await ask(async () => Promise.reject(new Error("down")))).state).toBe("unreachable");
  });
});

describe("ChainLine", () => {
  afterEach(cleanup);

  it("names the node and block and shows the confirmations", () => {
    render(<ChainLine chain={{ state: "verified", node: "gate-north", height: 116, confirmations: 3 }} />);
    expect(screen.getByText("Zincirde doğrulandı · gate-north · blok 116")).toBeTruthy();
    expect(screen.getByText("3/6 onay")).toBeTruthy();
  });

  it("says it is reading, and warns without a meter when the output is missing", () => {
    const { container, rerender } = render(<ChainLine chain="checking" />);
    expect(screen.getByText("Zincir okunuyor…")).toBeTruthy();
    rerender(<ChainLine chain={{ state: "missing", node: "gate-north", height: null, confirmations: null }} />);
    expect(screen.getByText(`${CHAIN_TEXT.missing} · gate-north`)).toBeTruthy();
    expect(container.querySelector(".ct-confirm")).toBeNull();
    expect(container.querySelector(".gate-result__chain").dataset.state).toBe("missing");
  });

  it("sits under the verdict, which stays the API's", () => {
    render(
      <ResultScreen
        result={{ kind: "accepted", ticketId: RESPONSE.ticket_id }}
        chain={{ state: "verified", node: "gate-north", height: 116, confirmations: 6 }}
        onDismiss={() => {}}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert.querySelector(".gate-result__title").textContent).toBe("Giriş onaylandı");
    expect(alert.querySelector(".gate-result__chain").textContent).toContain("6 onay · kesin");
  });
});

function toImageData(matrix, scale = 4, margin = 4) {
  const size = (matrix.length + 2 * margin) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  matrix.forEach((cells, row) =>
    cells.forEach((dark, col) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const i = (((row + margin) * scale + dy) * size + (col + margin) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }),
  );
  return { data, width: size, height: size };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), map };
}

describe("a scan at a gate with its own node", () => {
  let clock;
  let play;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 5) * 1000;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    play.mockRestore();
  });

  async function scan({ node, peer, verdict = { result: "accepted", ticket_id: RESPONSE.ticket_id } }) {
    const api = { createChallenge: vi.fn().mockResolvedValue(CHALLENGE), verify: vi.fn().mockResolvedValue(verdict) };
    const stream = { getTracks: () => [{ stop: vi.fn(), onended: null }] };
    let frame = null;
    render(
      <App
        api={api}
        node={node}
        peer={peer}
        storage={memoryStorage({ "campus-tickets-gate-settings": JSON.stringify(SETTINGS) })}
        now={() => clock}
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => frame, intervalMs: 100, cooldownMs: 10_000 }}
      />,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kamerayı aç" })));
    frame = toImageData(qrMatrix(JSON.stringify(RESPONSE)));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(async () => {});
    return api;
  }

  function fakeNode(output, name = "gate-north") {
    return {
      name,
      rest: {
        output: vi.fn(output),
        chainInfo: vi.fn(async () => ({ network: "regtest", height: 118, tip: "t" })),
      },
    };
  }

  it("shows its node in the header and checks the signed outpoint there after an accepted entry", async () => {
    const node = fakeNode(unspentAt(P2WSH));
    await scan({ node });
    expect(document.querySelector(".gate__header .ct-node").textContent).toContain("Kapı düğümü: gate-north");
    expect(node.rest.output).toHaveBeenCalledWith(RESPONSE.outpoint);
    expect(screen.getByText("Giriş onaylandı")).toBeTruthy();
    // No ticket list on this device, so the gate can say only that the output is there.
    expect(screen.getByText(`${CHAIN_TEXT.unspent} · gate-north · blok 116`)).toBeTruthy();
  });

  it("does not ask the node about a refused entry", async () => {
    const node = fakeNode(unspentAt(P2WSH));
    await scan({ node, verdict: { result: "rejected", ticket_id: RESPONSE.ticket_id, reason: "not_holder" } });
    expect(screen.getByText("Giriş reddedildi")).toBeTruthy();
    expect(node.rest.output).not.toHaveBeenCalled();
    expect(document.querySelector(".gate-result__chain")).toBeNull();
  });

  it("has no node and no chain line when none is given (a given API, as in tests)", async () => {
    await scan({ node: undefined });
    expect(screen.getByText("Giriş onaylandı")).toBeTruthy();
    expect(document.querySelector(".gate__header .ct-node")).toBeNull();
    expect(document.querySelector(".gate-result__chain")).toBeNull();
  });

  // GATE-17: the same outpoint, asked of a second node at the same time.
  it("asks the second node too and says it agrees, with both nodes in the header", async () => {
    const node = fakeNode(unspentAt(P2WSH));
    const peer = fakeNode(unspentAt(P2WSH), "gate-south");
    await scan({ node, peer });
    const chips = [...document.querySelectorAll(".gate__header .ct-node")].map((n) => n.textContent);
    expect(chips[0]).toContain("Kapı düğümü: gate-north");
    expect(chips[1]).toContain("İkinci düğüm: gate-south");
    expect(peer.rest.output).toHaveBeenCalledWith(RESPONSE.outpoint);
    const line = document.querySelector(".gate-result__peer");
    expect(line.textContent).toBe("İkinci düğüm gate-south: aynı cevap · 2/2 düğüm");
    expect(line.dataset.agrees).toBe("agree");
  });

  it("warns when the second node says the output is gone", async () => {
    const node = fakeNode(unspentAt(P2WSH));
    const peer = fakeNode(async () => ({ unspent: false, tip: 119 }), "gate-south");
    await scan({ node, peer });
    expect(screen.getByText("Giriş onaylandı")).toBeTruthy();
    const line = document.querySelector(".gate-result__peer");
    expect(line.dataset.agrees).toBe("disagree");
    expect(line.textContent).toBe(`İkinci düğüm gate-south: farklı cevap · ${CHAIN_TEXT.missing}`);
  });
});

describe("checkWithPeer", () => {
  const own = { rest: { output: unspentAt(P2WSH) } };
  const ask = (peer) =>
    checkWithPeer({
      nodeRest: own.rest,
      nodeName: "gate-north",
      peer,
      outpoint: RESPONSE.outpoint,
      witnessScriptHex: WITNESS,
    });

  it("is the plain check without a second node", async () => {
    expect(await ask(null)).toEqual({ state: "verified", node: "gate-north", height: 116, confirmations: 3 });
  });

  it("adds the second node's answer and whether it agrees", async () => {
    const agreeing = await ask({ name: "gate-south", rest: { output: unspentAt(P2WSH) } });
    expect(agreeing.state).toBe("verified");
    expect(agreeing.peer).toEqual({ node: "gate-south", state: "verified", height: 116, agrees: "agree" });
    const down = await ask({ name: "gate-south", rest: { output: async () => Promise.reject(new Error("x")) } });
    expect(down.peer).toMatchObject({ state: "unreachable", agrees: "unknown" });
    expect(peerText(down.peer)).toBe("İkinci düğüm gate-south: ulaşılamadı");
    const other = await ask({ name: "gate-south", rest: { output: unspentAt("0020" + "ff".repeat(32)) } });
    expect(other.peer.agrees).toBe("disagree");
    expect(peerText(other.peer)).toBe(`İkinci düğüm gate-south: farklı cevap · ${CHAIN_TEXT.mismatch}`);
  });

  it("only compares two answers", () => {
    expect(agreement({ state: "unreachable" }, { state: "verified" })).toBe("unknown");
    expect(peerText({ node: "s", state: "verified", agrees: "unknown" })).toBe(`İkinci düğüm s: ${CHAIN_TEXT.verified}`);
    expect(agreement({ state: "missing" }, { state: "missing" })).toBe("agree");
  });
});

describe("defaultPeer", () => {
  it("is the /peer proxy by default, a given REST root when set, and none when off", () => {
    expect(defaultPeer({}).name).toBe("ikinci düğüm");
    expect(defaultPeer({ VITE_PEER_NAME: "gate-south" }).name).toBe("gate-south");
    expect(typeof defaultPeer({ VITE_PEER_REST: "http://127.0.0.1:18503/rest" }).rest.output).toBe("function");
    expect(defaultPeer({ VITE_PEER_REST: "off" })).toBeNull();
  });
});

// GATE-17: the chain line comes after the verdict; the screen waits until it is read.
describe("ResultScreen hold with a chain line", () => {
  const RESULT = { kind: "accepted", ticketId: RESPONSE.ticket_id };
  const SETTLED = { state: "verified", node: "gate-north", height: 116, confirmations: 6 };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("closes on its own hold without a chain line", () => {
    const onDismiss = vi.fn();
    render(<ResultScreen result={RESULT} onDismiss={onDismiss} holdMs={{ accepted: 1000 }} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("stays up until a late chain answer has been shown for CHAIN_HOLD_MS", () => {
    const onDismiss = vi.fn();
    const props = { result: RESULT, onDismiss, holdMs: { accepted: 1000 } };
    const { rerender } = render(<ResultScreen {...props} chain="checking" />);
    act(() => vi.advanceTimersByTime(1500));
    expect(onDismiss).not.toHaveBeenCalled();
    rerender(<ResultScreen {...props} chain={SETTLED} />);
    act(() => vi.advanceTimersByTime(CHAIN_HOLD_MS - 1));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("does not wait for nodes that never answer past the cap", () => {
    const onDismiss = vi.fn();
    render(<ResultScreen result={RESULT} chain="checking" onDismiss={onDismiss} holdMs={{ accepted: 1000 }} />);
    act(() => vi.advanceTimersByTime(1000 + CHAIN_WAIT_MAX_MS - 1));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

// GATE-18: the headers from the ticket's block up, re-hashed on the gate.
describe("proof of work at the gate", () => {
  afterEach(cleanup);

  async function mine(fromHeight, count) {
    const headers = [];
    let previous = "00".repeat(32);
    for (let i = 0; i < count; i++) {
      const fields = {
        height: fromHeight + i,
        version: 536870912,
        previous,
        merkleroot: String(i).padStart(2, "0").repeat(32),
        time: 1796746192 + i,
        bits: "207fffff",
      };
      let nonce = 0;
      let hash = await headerHash({ ...fields, nonce });
      while (!meetsTarget(hash, fields.bits)) hash = await headerHash({ ...fields, nonce: ++nonce });
      headers.push({ ...fields, nonce, hash });
      previous = hash;
    }
    return headers;
  }

  const nodeWith = (headers, output = unspentAt(P2WSH)) => ({
    output,
    headers: vi.fn(async (from, count) => headers.filter((h) => h.height >= from).slice(0, count)),
  });

  it("checks the headers from the ticket's block to the tip, at most six", async () => {
    const headers = await mine(116, 3);
    const node = nodeWith(headers);
    const result = await checkOnChain({ nodeRest: node, nodeName: "gate-north", outpoint: RESPONSE.outpoint, witnessScriptHex: WITNESS });
    expect(node.headers).toHaveBeenCalledWith(116, 3);
    expect(result).toEqual({
      state: "verified",
      node: "gate-north",
      height: 116,
      confirmations: 3,
      work: { state: "valid", count: 3, failedAt: null },
    });
    const deep = nodeWith(await mine(100, 6), async () => ({ unspent: true, tip: 140, height: 100, confirmations: 41 }));
    await checkWork(deep, await deep.output());
    expect(deep.headers).toHaveBeenCalledWith(100, 6);
  });

  it("names the block where the headers fail, and skips what it cannot check", async () => {
    const headers = await mine(116, 3);
    const broken = [headers[0], { ...headers[1], nonce: headers[1].nonce + 1 }, headers[2]];
    const output = await unspentAt(P2WSH)();
    expect(await checkWork(nodeWith(broken), output)).toMatchObject({ state: "bad-hash", failedAt: 117 });
    expect(await checkWork(nodeWith(headers), { ...output, height: null })).toBeNull();
    expect(await checkWork({ output: unspentAt(P2WSH) }, output)).toBeNull();
    expect(await checkWork({ headers: async () => Promise.reject(new Error("down")) }, output)).toBeNull();
    expect(await checkWork(nodeWith(await mine(117, 2)), output)).toBeNull();
  });

  it("says what the headers showed under the chain line", () => {
    expect(workText({ state: "valid", count: 3 })).toBe("İş kanıtı: 3 başlık bu cihazda hashlendi, birbirine bağlı");
    expect(workText({ state: "valid", count: 1 })).toBe("İş kanıtı: bloğun başlığı bu cihazda hashlendi");
    expect(workText({ state: "broken-link", failedAt: 118 })).toBe("İş kanıtı tutmuyor · blok 118");
    const { container } = render(
      <ChainLine
        chain={{
          state: "verified",
          node: "gate-north",
          height: 116,
          confirmations: 3,
          work: { state: "bad-work", count: 3, failedAt: 117 },
        }}
      />,
    );
    const line = container.querySelector(".gate-result__work");
    expect(line.dataset.state).toBe("bad-work");
    expect(line.textContent).toBe("İş kanıtı tutmuyor · blok 117");
  });
});
