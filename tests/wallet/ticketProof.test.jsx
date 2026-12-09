// @vitest-environment jsdom
// WALLET-16: a ticket's proof, read from the wallet's own node: where the output
// is, how deep, and what the stub says when the node does not know it or is down.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeProofQr, headerHash, meetsTarget, merkleRoot, verifyBundle } from "../../packages/ui/src/index.js";
import {
  TicketProof,
  WalletNode,
  defaultNode,
  defaultPeer,
  headerProof,
  outputsAgree,
  peerProofText,
  saveBundle,
  headerText,
  merkleProof,
  merkleText,
  proofQrText,
  proofText,
  scriptKind,
  verifyCommand,
} from "../../apps/wallet/src/chain/TicketProof.jsx";
import { cachedText, loadProof, saveProof } from "../../apps/wallet/src/chain/proofCache.js";

// WALLET-23: TicketProof keeps proofs in localStorage by default; start every test clean.
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const OUTPOINT = `${"cd".repeat(32)}:1`;
const MINED = { unspent: true, tip: 118, height: 116, confirmations: 3, scriptHex: "0020ab", valueSats: 1000 };

function renderProof(output, name = "campus", block = undefined, extra = {}) {
  const node = output === null ? null : { name, rest: { output: vi.fn(output), block: vi.fn(block), ...extra } };
  render(
    <WalletNode.Provider value={node}>
      <TicketProof outpoint={OUTPOINT} pollMs={0} />
    </WalletNode.Provider>,
  );
  return node;
}

async function settle() {
  await act(async () => {});
  await act(async () => {});
}

describe("proofText", () => {
  it("says where the output is, or why it cannot say", () => {
    expect(proofText(MINED, null, "campus")).toBe("campus düğümünde · blok 116");
    expect(proofText({ ...MINED, height: null, confirmations: 0 }, null, "campus")).toBe(
      "Mempool'da, campus düğümü blok bekliyor",
    );
    expect(proofText({ unspent: false, tip: 118 }, null, "campus")).toBe("Çıktı campus düğümünde yok ya da harcanmış");
    expect(proofText(undefined, new Error("x"), "campus")).toBe("campus düğümüne ulaşılamadı");
    expect(proofText(undefined, null, "campus")).toBe("campus düğümünden okunuyor…");
  });
});

describe("TicketProof", () => {
  it("reads the ticket's output from the wallet's node and shows block and confirmations", async () => {
    const node = renderProof(async () => MINED);
    await settle();
    expect(node.rest.output).toHaveBeenCalledWith(OUTPOINT);
    expect(screen.getByText("Zincirdeki kanıt")).toBeTruthy();
    expect(screen.getByText("campus düğümünde · blok 116")).toBeTruthy();
    expect(screen.getByText("3/6 onay")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Bilet çıktısı kimliğini kopyala" })).toBeTruthy();
    const result = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });

  it("has no meter and a warning when the node does not hold the output", async () => {
    renderProof(async () => ({ unspent: false, tip: 118 }));
    await settle();
    expect(document.querySelector(".wallet__proof").dataset.state).toBe("missing");
    expect(document.querySelector(".ct-confirm")).toBeNull();
  });

  it("says when its node does not answer", async () => {
    renderProof(async () => Promise.reject(new Error("refused")));
    await settle();
    expect(document.querySelector(".wallet__proof").dataset.state).toBe("unreachable");
    expect(screen.getByText("campus düğümüne ulaşılamadı")).toBeTruthy();
  });

  it("still shows the output without a node", async () => {
    renderProof(null);
    await settle();
    expect(screen.getByText(`Bilet çıktısı ${OUTPOINT}`)).toBeTruthy();
    expect(document.querySelector(".wallet__proof-where")).toBeNull();
  });
});

// WALLET-17: check the proof yourself.
describe("verify yourself", () => {
  it("builds the gettxout command and names the lock", () => {
    expect(verifyCommand(OUTPOINT)).toBe(`bitcoin-cli gettxout ${"cd".repeat(32)} 1`);
    expect(verifyCommand("ab")).toBe("bitcoin-cli gettxout ab 0");
    expect(scriptKind(`0020${"ab".repeat(32)}`)).toBe("P2WSH: sizin anahtarınız ve kulübün anahtarı birlikte");
    expect(scriptKind(`0014${"ab".repeat(20)}`)).toBe("P2WPKH: tek anahtar");
    expect(scriptKind("6a")).toBe("Bilinmeyen betik");
    expect(scriptKind()).toBe("Bilinmeyen betik");
  });

  it("shows the script, value and command under the proof, and copies the command", async () => {
    const script = `0020${"ab".repeat(32)}`;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderProof(async () => ({ ...MINED, scriptHex: script, valueSats: 1500 }));
    await settle();
    const details = document.querySelector(".wallet__verify");
    expect(details.querySelector("summary").textContent).toBe("Kendin doğrula");
    expect(details.textContent).toContain(script);
    expect(details.textContent).toContain("1.500 sat");
    expect(details.textContent).toContain(`bitcoin-cli gettxout ${"cd".repeat(32)} 1`);
    await act(async () => screen.getByRole("button", { name: "Komutu kopyala" }).click());
    expect(writeText).toHaveBeenCalledWith(`bitcoin-cli gettxout ${"cd".repeat(32)} 1`);
    expect(screen.getByRole("button", { name: "Kopyalandı" })).toBeTruthy();
    const results = await axe.run(details);
    expect(results.violations).toEqual([]);
  });

  it("is not offered for an output the node does not have", async () => {
    renderProof(async () => ({ unspent: false, tip: 118 }));
    await settle();
    expect(document.querySelector(".wallet__verify")).toBeNull();
  });
});

// WALLET-18: the ticket's transaction proved into its block on the device.
describe("Merkle proof", () => {
  const TXID = "cd".repeat(32);
  const others = ["01".repeat(32), "02".repeat(32)];

  async function blockWith(txids) {
    return { height: 116, hash: "h116", time: 0, merkleroot: await merkleRoot(txids), txids, previous: null };
  }

  it("proves the outpoint's txid into the block the node names", async () => {
    const txids = [others[0], TXID, others[1]];
    const block = await blockWith(txids);
    const rest = { block: vi.fn(async () => block) };
    const proof = await merkleProof(rest, OUTPOINT, 116);
    expect(rest.block).toHaveBeenCalledWith(116);
    expect(proof).toMatchObject({ state: "included", index: 1, depth: 2, txCount: 3, height: 116 });
    expect(merkleText(proof)).toBe("İşlem blok 116 başlığına bağlı: 2 adımlık Merkle yolu, 3 işlem arasından");
  });

  it("says when the tx is missing, the block does not add up, or cannot be read", async () => {
    const block = await blockWith(others);
    expect((await merkleProof({ block: async () => block }, OUTPOINT, 116)).state).toBe("absent");
    const forged = { ...(await blockWith([TXID, ...others])), merkleroot: "00".repeat(32) };
    const proof = await merkleProof({ block: async () => forged }, OUTPOINT, 116);
    expect(proof.state).toBe("mismatch");
    expect(merkleText(proof)).toBe("blok 116 işlemleri başlıktaki Merkle köküne uymuyor");
    expect(merkleText({ state: "absent", height: 116 })).toBe("İşlem blok 116 içinde bulunamadı");
    expect(merkleText({ state: "included", height: 9, depth: 0, txCount: 1 })).toBe(
      "İşlem blok 9 başlığına bağlı: bloktaki tek işlem, 1 işlem arasından",
    );
    expect(merkleText(undefined, new Error("down"))).toBe("Blok düğümden okunamadı");
    expect(merkleText(undefined)).toBe("Merkle kanıtı hesaplanıyor…");
  });

  it("reads the block only when the holder opens the check, then shows the root", async () => {
    const block = await blockWith([TXID]);
    const node = renderProof(async () => MINED, "campus", async () => block);
    await settle();
    expect(node.rest.block).not.toHaveBeenCalled();
    const details = document.querySelector(".wallet__verify");
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await waitFor(() => expect(details.querySelector(".wallet__merkle").dataset.state).toBe("included"));
    expect(node.rest.block).toHaveBeenCalledWith(116);
    const status = details.querySelector(".wallet__merkle");
    expect(status.textContent).toContain("bloktaki tek işlem");
    expect(status.textContent).toContain(block.merkleroot);
    expect((await axe.run(details)).violations).toEqual([]);
  });

  it("does not try for an output still in the mempool", async () => {
    const node = renderProof(async () => ({ ...MINED, height: null, confirmations: 0 }));
    await settle();
    const details = document.querySelector(".wallet__verify");
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await settle();
    expect(node.rest.block).not.toHaveBeenCalled();
    expect(details.querySelector(".wallet__merkle")).toBeNull();
  });
});

// WALLET-19: the headers from the ticket's block to the tip, re-hashed on the device.
describe("header chain", () => {
  const TXID = "cd".repeat(32);

  /** Regtest-style headers on top of each other, each with a nonce that meets its target. */
  async function chain(fromHeight, roots) {
    const headers = [];
    let previous = "00".repeat(32);
    for (const [i, merkleroot] of roots.entries()) {
      const fields = { height: fromHeight + i, version: 536870912, previous, merkleroot, time: 1796746192 + i, bits: "207fffff" };
      let nonce = 0;
      let hash = await headerHash({ ...fields, nonce });
      while (!meetsTarget(hash, fields.bits)) hash = await headerHash({ ...fields, nonce: ++nonce });
      headers.push({ ...fields, nonce, hash });
      previous = hash;
    }
    return headers;
  }

  function restWith(headers, tip) {
    return {
      chainInfo: vi.fn(async () => ({ height: tip })),
      headers: vi.fn(async (from, count) => headers.filter((h) => h.height >= from).slice(0, count)),
    };
  }

  it("re-hashes every header from the block to the tip", async () => {
    const root = await merkleRoot([TXID]);
    const headers = await chain(116, [root, "11".repeat(32), "22".repeat(32)]);
    const rest = restWith(headers, 118);
    const check = await headerProof(rest, 116, root);
    expect(rest.headers).toHaveBeenCalledWith(116, 3);
    expect(check).toEqual({ state: "valid", count: 3, failedAt: null, from: 116, headers });
    expect(headerText(check)).toBe(
      "Blok 116 ve üstündeki 2 blok bu cihazda hashlendi: hepsi iş kanıtını taşıyor ve birbirine bağlı",
    );
    expect(headerText({ state: "valid", count: 1, from: 116 })).toBe(
      "Blok 116 başlığı bu cihazda hashlendi ve iş kanıtını taşıyor",
    );
  });

  it("caps the headers it reads and refuses a chain that does not hold", async () => {
    const root = await merkleRoot([TXID]);
    const headers = await chain(116, [root, "11".repeat(32)]);
    const capped = restWith(headers, 116 + 500);
    await headerProof(capped, 116, root);
    expect(capped.headers).toHaveBeenCalledWith(116, 100);

    const edited = [headers[0], { ...headers[1], merkleroot: "33".repeat(32) }];
    const bad = await headerProof(restWith(edited, 117), 116, root);
    expect(bad).toMatchObject({ state: "bad-hash", failedAt: 117 });
    expect(headerText(bad)).toBe("Blok 117 başlığı bildirilen hash'e uymuyor");

    const other = await headerProof(restWith(headers, 117), 116, "44".repeat(32));
    expect(other.state).toBe("other-block");
    expect(headerText(other)).toBe("Blok 116 başlığı Merkle kanıtındaki bloğa uymuyor");
    expect(headerText({ state: "bad-work", failedAt: 5 })).toBe("Blok 5 hash'i hedefin üstünde: iş kanıtı yok");
    expect(headerText({ state: "broken-link", failedAt: 5 })).toBe("Blok 5 bir önceki bloğa bağlanmıyor");
    expect(headerText(undefined, new Error("down"))).toBe("Başlıklar düğümden okunamadı");
    expect(headerText(undefined)).toBe("Başlıklar bu cihazda hashleniyor…");
  });

  it("shows the header check under the Merkle proof, and warns when it fails", async () => {
    const root = await merkleRoot([TXID]);
    const headers = await chain(116, [root, "11".repeat(32), "22".repeat(32)]);
    const block = { ...headers[0], txids: [TXID] };
    renderProof(async () => MINED, "campus", async () => block, restWith(headers, 118));
    await settle();
    const details = document.querySelector(".wallet__verify");
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const line = () => details.querySelector("[data-headers]");
    await waitFor(() => expect(line()?.dataset.headers).toBe("valid"));
    expect(line().textContent).toContain("üstündeki 2 blok");
    expect(details.querySelector(".wallet__merkle").dataset.state).toBe("included");
    cleanup();

    const broken = [headers[0], headers[1], { ...headers[2], previous: headers[0].hash }];
    renderProof(async () => MINED, "campus", async () => block, restWith(broken, 118));
    await settle();
    const again = document.querySelector(".wallet__verify");
    again.open = true;
    fireEvent(again, new Event("toggle"));
    await waitFor(() => expect(again.querySelector(".wallet__merkle").dataset.state).toBe("bad-header"));
    expect(again.querySelector("[data-headers]").textContent).toBe("Blok 118 bir önceki bloğa bağlanmıyor");
  });
});

// WALLET-20: the same question asked of a second node.
describe("second node", () => {
  const MISSING = { unspent: false, tip: 118 };
  const POOL = { ...MINED, height: null, confirmations: 0 };

  it("agrees only on the same block, or on both not having the output", () => {
    expect(outputsAgree(MINED, { ...MINED, confirmations: 4, tip: 119 })).toBe("agree");
    expect(outputsAgree(MISSING, { unspent: false, tip: 117 })).toBe("agree");
    expect(outputsAgree(POOL, POOL)).toBe("agree");
    expect(outputsAgree(MINED, { ...MINED, height: 117 })).toBe("disagree");
    expect(outputsAgree(MINED, MISSING)).toBe("disagree");
    expect(outputsAgree(MINED, POOL)).toBe("disagree");
    expect(outputsAgree(undefined, MINED)).toBe("unknown");
    expect(outputsAgree(MINED, undefined)).toBe("unknown");
  });

  it("says what the second node answered", () => {
    expect(peerProofText("club", MINED, MINED)).toBe("İkinci düğüm club: aynı cevap · 2/2 düğüm");
    expect(peerProofText("club", MINED, { ...MINED, height: 115 })).toBe("İkinci düğüm club: farklı cevap · blok 115");
    expect(peerProofText("club", MINED, MISSING)).toBe("İkinci düğüm club: farklı cevap · çıktı bu düğümde yok");
    expect(peerProofText("club", MINED, POOL)).toBe("İkinci düğüm club: farklı cevap · mempool'da");
    expect(peerProofText("club", undefined, MINED)).toBe("İkinci düğüm club: blok 116");
    expect(peerProofText("club", MINED, undefined)).toBe("İkinci düğüm club: okunuyor…");
    expect(peerProofText("club", MINED, undefined, new Error("x"))).toBe("İkinci düğüm club: ulaşılamadı");
  });

  it("is on by default at /peer and can be switched off", () => {
    expect(defaultPeer({ VITE_PEER_REST: "off" })).toBeNull();
    expect(defaultPeer({}).name).toBe("ikinci düğüm");
    expect(defaultPeer({ VITE_PEER_NAME: "club" }).name).toBe("club");
    expect(defaultNode({ VITE_PEER_REST: "off" }).peer).toBeNull();
    expect(defaultNode({}).peer.rest.output).toBeTypeOf("function");
  });

  it("shows the second node's answer under the proof", async () => {
    const peer = { name: "club", rest: { output: vi.fn(async () => MINED) } };
    const node = { name: "campus", rest: { output: vi.fn(async () => MINED), block: vi.fn() }, peer };
    render(
      <WalletNode.Provider value={node}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} />
      </WalletNode.Provider>,
    );
    await settle();
    expect(peer.rest.output).toHaveBeenCalledWith(OUTPOINT);
    const line = document.querySelector(".wallet__proof-peer");
    expect(line.dataset.agrees).toBe("agree");
    expect(line.textContent).toBe("İkinci düğüm club: aynı cevap · 2/2 düğüm");
    cleanup();

    const liar = { name: "club", rest: { output: vi.fn(async () => MISSING) } };
    render(
      <WalletNode.Provider value={{ ...node, peer: liar }}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} />
      </WalletNode.Provider>,
    );
    await settle();
    expect(document.querySelector(".wallet__proof-peer").dataset.agrees).toBe("disagree");
    expect((await axe.run(document.querySelector(".wallet__proof"))).violations).toEqual([]);
  });

  it("has no second line without a second node", async () => {
    renderProof(async () => MINED);
    await settle();
    expect(document.querySelector(".wallet__proof-peer")).toBeNull();
  });
});

// WALLET-21: the checked proof saved as a file.
describe("proof file", () => {
  const TXID = "cd".repeat(32);

  async function mined(fromHeight, roots) {
    const headers = [];
    let previous = "00".repeat(32);
    for (const [i, merkleroot] of roots.entries()) {
      const fields = { height: fromHeight + i, version: 536870912, previous, merkleroot, time: 1796746192 + i, bits: "207fffff" };
      let nonce = 0;
      let hash = await headerHash({ ...fields, nonce });
      while (!meetsTarget(hash, fields.bits)) hash = await headerHash({ ...fields, nonce: ++nonce });
      headers.push({ ...fields, nonce, hash });
      previous = hash;
    }
    return headers;
  }

  it("writes a file that verifies on its own", async () => {
    const txids = ["01".repeat(32), TXID];
    const headers = await mined(116, [await merkleRoot(txids), "11".repeat(32)]);
    const save = vi.fn();
    const bundle = await saveBundle({ outpoint: OUTPOINT, block: { ...headers[0], txids }, headers, save });
    expect(save).toHaveBeenCalledWith("bilet-kaniti-cdcdcdcd-1.json", bundle);
    expect(await verifyBundle(JSON.parse(JSON.stringify(bundle)))).toMatchObject({ state: "valid", confirmations: 2 });
  });

  it("offers the file only once the header chain holds", async () => {
    const txids = [TXID];
    const headers = await mined(116, [await merkleRoot(txids), "11".repeat(32), "22".repeat(32)]);
    const save = vi.fn();
    const node = {
      name: "campus",
      rest: {
        output: vi.fn(async () => MINED),
        block: vi.fn(async () => ({ ...headers[0], txids })),
        chainInfo: vi.fn(async () => ({ height: 118 })),
        headers: vi.fn(async (from, count) => headers.filter((h) => h.height >= from).slice(0, count)),
      },
    };
    render(
      <WalletNode.Provider value={node}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} save={save} />
      </WalletNode.Provider>,
    );
    await settle();
    const details = document.querySelector(".wallet__verify");
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const button = await screen.findByRole("button", { name: "Kanıtı indir" });
    expect(screen.getByText(/çıktının hâlâ harcanmamış olduğunu göstermez/)).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const [name, bundle] = save.mock.calls[0];
    expect(name).toBe("bilet-kaniti-cdcdcdcd-1.json");
    expect(bundle.headers.map((h) => h.height)).toEqual([117, 118]);
    expect(await screen.findByText(/bilet-kaniti-cdcdcdcd-1.json kaydedildi/)).toBeTruthy();
    // WALLET-23: what the device checked is kept with the ticket's last proof.
    expect(loadProof(localStorage, OUTPOINT)).toMatchObject({ seen: { height: 116 }, checked: { height: 116, count: 3 } });
    // WALLET-24: the same proof as one QR code, shown and hidden again.
    fireEvent.click(screen.getByRole("button", { name: "QR olarak göster" }));
    expect(await screen.findByRole("img", { name: "Bilet kanıtı QR kodu" })).toBeTruthy();
    const hide = screen.getByRole("button", { name: "QR'ı gizle" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    expect((await axe.run(document.body, { rules: { region: { enabled: false } } })).violations).toEqual([]);
    fireEvent.click(hide);
    expect(screen.queryByRole("img", { name: "Bilet kanıtı QR kodu" })).toBeNull();
  });

  it("packs the proof into QR text that decodes to a valid bundle", async () => {
    const txids = ["01".repeat(32), TXID];
    const headers = await mined(116, [await merkleRoot(txids), "11".repeat(32), "22".repeat(32)]);
    const text = await proofQrText({ outpoint: OUTPOINT, block: { ...headers[0], txids }, headers });
    expect(text.startsWith("CTP1:")).toBe(true);
    const bundle = await decodeProofQr(text);
    expect(bundle.outpoint).toBe(OUTPOINT);
    expect(await verifyBundle(bundle)).toMatchObject({ state: "valid", height: 116, confirmations: 3 });
  });

  it("offers no file while the header chain fails", async () => {
    const txids = [TXID];
    const headers = await mined(116, [await merkleRoot(txids), "11".repeat(32)]);
    const broken = [headers[0], { ...headers[1], previous: "00".repeat(32) }];
    const node = {
      name: "campus",
      rest: {
        output: vi.fn(async () => MINED),
        block: vi.fn(async () => ({ ...headers[0], txids })),
        chainInfo: vi.fn(async () => ({ height: 117 })),
        headers: vi.fn(async () => broken),
      },
    };
    render(
      <WalletNode.Provider value={node}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} />
      </WalletNode.Provider>,
    );
    await settle();
    const details = document.querySelector(".wallet__verify");
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await waitFor(() => expect(details.querySelector(".wallet__merkle").dataset.state).toBe("bad-header"));
    expect(screen.queryByRole("button", { name: "Kanıtı indir" })).toBeNull();
  });
});

// WALLET-23: the last proof this device saw, shown while the node is out of reach.
describe("kept proof", () => {
  function memoryStorage() {
    const map = new Map();
    return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), map };
  }

  it("keeps, merges and words the last proof", () => {
    const storage = memoryStorage();
    expect(loadProof(storage, OUTPOINT)).toBeNull();
    saveProof(storage, OUTPOINT, { seen: { height: 116, confirmations: 3, tip: 118, node: "campus", at: 0 } });
    saveProof(storage, OUTPOINT, { checked: { height: 116, count: 3, at: 0 } });
    const kept = loadProof(storage, OUTPOINT);
    expect(kept.seen.height).toBe(116);
    expect(cachedText(kept, 12 * 60_000)).toBe(
      "Son doğrulama 12 dk önce: blok 116, 3 onay (campus) · Merkle yolu ve 3 başlık bu cihazda denetlendi",
    );
    // A device check of another block is not claimed for this one.
    expect(cachedText({ ...kept, checked: { height: 115, count: 2 } }, 30_000)).toBe(
      "Son doğrulama 30 sn önce: blok 116, 3 onay (campus)",
    );
    expect(cachedText(null)).toBeNull();
    const broken = { getItem: () => "{", setItem: () => { throw new Error("full"); } };
    expect(loadProof(broken, OUTPOINT)).toBeNull();
    expect(saveProof(broken, OUTPOINT, { seen: {} })).toBeNull();
  });

  it("saves a mined answer and shows it, dated, when the node stops answering", async () => {
    const storage = memoryStorage();
    const now = () => 1_000_000;
    let up = true;
    const node = {
      name: "campus",
      rest: { output: vi.fn(async () => (up ? MINED : Promise.reject(new Error("offline")))), block: vi.fn() },
    };
    render(
      <WalletNode.Provider value={node}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} storage={storage} now={now} />
      </WalletNode.Provider>,
    );
    await settle();
    expect(document.querySelector(".wallet__proof-cached")).toBeNull();
    expect([...storage.map.keys()]).toEqual([`campus-tickets-wallet-proof:${OUTPOINT}`]);
    cleanup();

    // Later, offline: a fresh page with no answer from the node.
    up = false;
    render(
      <WalletNode.Provider value={node}>
        <TicketProof outpoint={OUTPOINT} pollMs={0} storage={storage} now={() => 1_000_000 + 5 * 60_000} />
      </WalletNode.Provider>,
    );
    await settle();
    expect(document.querySelector(".wallet__proof-where").textContent).toBe("campus düğümüne ulaşılamadı");
    expect(document.querySelector(".wallet__proof-cached").textContent).toBe(
      "Son doğrulama 5 dk önce: blok 116, 3 onay (campus)",
    );
  });
});
