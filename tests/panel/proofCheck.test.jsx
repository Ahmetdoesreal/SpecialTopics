// @vitest-environment jsdom
// PANEL-21: a ticket proof file from the wallet, checked in the panel.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBundle, headerHash, meetsTarget, merkleRoot } from "../../packages/ui/src/index.js";
import {
  bundleText,
  checkProofFile,
  clubText,
  onClubChain,
  ProofCheck,
} from "../../apps/organizer-panel/src/chain/ProofCheck.jsx";

afterEach(cleanup);

const TXID = "cd".repeat(32);

async function mine(fromHeight, roots) {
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

async function proofFile() {
  const txids = ["01".repeat(32), TXID];
  const headers = await mine(116, [await merkleRoot(txids), "11".repeat(32), "22".repeat(32)]);
  const bundle = await buildBundle({ outpoint: `${TXID}:0`, block: { ...headers[0], txids }, headers });
  return { bundle, headers, text: JSON.stringify(bundle) };
}

function clubNode(hash, tip = 120) {
  return { block: vi.fn(async (height) => ({ height, hash })), chainInfo: vi.fn(async () => ({ height: tip })) };
}

/** Picks a file and waits until the check (Web Crypto, so not a few ticks) has answered. */
async function choose(text) {
  const input = screen.getByLabelText("Kanıt dosyası (.json)");
  await act(async () => {
    fireEvent.change(input, { target: { files: [{ name: "kanit.json", text: async () => text }] } });
  });
  await waitFor(() => expect(document.querySelector(".panel__proof-note")).toBeNull());
}

describe("bundleText and clubText", () => {
  it("say what the file check and the club node found", () => {
    expect(bundleText({ state: "valid", height: 116, confirmations: 3, depth: 1 })).toBe(
      "İşlem blok 116 içinde, üstünde 2 blok daha (3 onay) · 1 adımlık Merkle yolu",
    );
    expect(bundleText({ state: "valid", height: 9, confirmations: 1, depth: 0 })).toBe(
      "İşlem blok 9 içinde, üstünde 0 blok daha (1 onay) · bloktaki tek işlem",
    );
    expect(bundleText({ state: "bad-merkle" })).toBe("İşlemin Merkle yolu bloğun köküne ulaşmıyor");
    expect(bundleText({ state: "bad-block" })).toBe("Blok başlığı kendi hash'ine uymuyor ya da iş kanıtı yok");
    expect(bundleText({ state: "bad-chain", failedAt: 118 })).toBe("Üstteki blok 118 zincire uymuyor");
    expect(bundleText({ state: "malformed" })).toBe("Dosya eksik ya da bozuk");
    expect(clubText({ state: "same", confirmations: 5 })).toBe("Kulüp düğümünün zincirinde de aynı blok · şimdi 5 onay");
    expect(clubText({ state: "other" })).toBe(
      "Kulüp düğümünde bu yükseklikte başka bir blok var: kanıt terk edilmiş bir dalda",
    );
    expect(clubText({ state: "unreachable" })).toBe("Kulüp düğümüne ulaşılamadı; yalnızca dosya denetlendi");
  });
});

describe("checkProofFile", () => {
  it("verifies the file, then asks the club node where its block is now", async () => {
    const { bundle, text } = await proofFile();
    const node = clubNode(bundle.block.hash);
    const result = await checkProofFile(text, node);
    expect(result).toMatchObject({ state: "valid", height: 116, confirmations: 3, club: { state: "same", confirmations: 5 } });
    expect(node.block).toHaveBeenCalledWith(116);
    expect((await onClubChain(clubNode("ff".repeat(32)), bundle)).state).toBe("other");
    const down = { block: async () => Promise.reject(new Error("down")), chainInfo: async () => ({ height: 1 }) };
    expect((await onClubChain(down, bundle)).state).toBe("unreachable");
    expect((await checkProofFile(text, null)).club).toBeNull();
  });

  it("does not ask the node about a proof that fails, or a file that is not one", async () => {
    const { bundle } = await proofFile();
    const node = clubNode(bundle.block.hash);
    const edited = JSON.stringify({ ...bundle, merkle: { ...bundle.merkle, index: 0 } });
    expect(await checkProofFile(edited, node)).toMatchObject({ state: "bad-merkle", club: null });
    expect(node.block).not.toHaveBeenCalled();
    expect(await checkProofFile("hello", node)).toEqual({ state: "not-a-proof" });
  });
});

describe("ProofCheck", () => {
  it("shows a valid proof, its transaction and the club node's answer", async () => {
    const { bundle, text } = await proofFile();
    render(<ProofCheck nodeRest={clubNode(bundle.block.hash)} />);
    await choose(text);
    const result = document.querySelector(".panel__proof-result");
    expect(result.dataset.state).toBe("valid");
    const notice = within(result).getByRole("status");
    expect(notice.textContent).toContain("Kanıt geçerli");
    expect(notice.textContent).toContain("üstünde 2 blok daha (3 onay)");
    expect(result.textContent).toContain("Biletin işlemi");
    expect(result.querySelector(".panel__proof-club").textContent).toBe(
      "Kulüp düğümünün zincirinde de aynı blok · şimdi 5 onay",
    );
    expect((await axe.run(document.body, { rules: { region: { enabled: false } } })).violations).toEqual([]);
  });

  it("warns about a proof that does not hold and a file that is not a proof", async () => {
    const { bundle } = await proofFile();
    render(<ProofCheck />);
    await choose(JSON.stringify({ ...bundle, headers: [bundle.headers[1]] }));
    expect(screen.getByRole("alert").textContent).toContain("Üstteki blok 118 zincire uymuyor");
    cleanup();
    render(<ProofCheck />);
    expect(document.querySelector(".panel__proof-club")).toBeNull();
    await choose("{");
    expect(screen.getByRole("alert").textContent).toBe("Bu bir bilet kanıtı dosyası değil");
  });
});
