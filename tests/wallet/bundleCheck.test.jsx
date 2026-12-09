// @vitest-environment jsdom
// WALLET-22: a buyer checks the seller's ticket proof file before paying.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBundle, encodeProofQr, headerHash, meetsTarget, merkleRoot } from "../../packages/ui/src/index.js";
import {
  BundleCheck,
  checkSellerProof,
  sellerProofOk,
  sellerProofText,
} from "../../apps/wallet/src/chain/BundleCheck.jsx";
import { WalletNode } from "../../apps/wallet/src/chain/TicketProof.jsx";

afterEach(cleanup);

const TXID = "cd".repeat(32);
const OUTPOINT = `${TXID}:0`;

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

async function proofText() {
  const txids = ["01".repeat(32), TXID];
  const headers = await mine(116, [await merkleRoot(txids), "11".repeat(32)]);
  const bundle = await buildBundle({ outpoint: OUTPOINT, block: { ...headers[0], txids }, headers });
  return { bundle, text: JSON.stringify(bundle) };
}

const nodeAnswering = (answer) => ({ name: "campus", rest: { output: vi.fn(answer) } });
const UNSPENT = async () => ({ unspent: true, tip: 120, height: 116, confirmations: 5 });

describe("checkSellerProof", () => {
  it("checks the file, then asks the buyer's node whether the output is still unspent", async () => {
    const { text } = await proofText();
    const node = nodeAnswering(UNSPENT);
    const result = await checkSellerProof(text, node);
    expect(node.rest.output).toHaveBeenCalledWith(OUTPOINT);
    expect(result).toMatchObject({ state: "valid", height: 116, confirmations: 2, now: { state: "unspent", confirmations: 5 } });
    expect(sellerProofOk(result)).toBe(true);
    expect(sellerProofText(result, "campus")).toBe(
      "Kanıt: işlem blok 116 içinde, 2 blok iş kanıtıyla. Cüzdanın düğümü (campus): bilet hâlâ bu çıktıda, harcanmamış",
    );
  });

  it("warns when the output is spent, in another block, or the node is down", async () => {
    const { text } = await proofText();
    const spent = await checkSellerProof(text, nodeAnswering(async () => ({ unspent: false, tip: 120 })));
    expect(spent.now).toEqual({ state: "spent" });
    expect(sellerProofOk(spent)).toBe(false);
    expect(sellerProofText(spent)).toContain("Cüzdanın düğümü: çıktı harcanmış, bilet başkasına geçmiş olabilir");
    const moved = await checkSellerProof(text, nodeAnswering(async () => ({ unspent: true, tip: 120, height: 118, confirmations: 3 })));
    expect(sellerProofText(moved, "campus")).toContain("çıktı başka bir blokta, kanıt eski bir dalda");
    const down = await checkSellerProof(text, nodeAnswering(async () => Promise.reject(new Error("down"))));
    expect(sellerProofText(down, "campus")).toContain("Cüzdanın düğümü (campus) yanıt vermedi");
    const noNode = await checkSellerProof(text, null);
    expect(noNode.now).toBeNull();
    expect(sellerProofOk(noNode)).toBe(false);
    expect(sellerProofText(noNode)).toBe("Kanıt: işlem blok 116 içinde, 2 blok iş kanıtıyla");
  });

  it("does not ask the node about a file that fails or is not a proof", async () => {
    const { bundle } = await proofText();
    const node = nodeAnswering(UNSPENT);
    const forged = await checkSellerProof(JSON.stringify({ ...bundle, merkle: { ...bundle.merkle, index: 0 } }), node);
    expect(forged.state).toBe("bad-merkle");
    expect(sellerProofText(forged)).toBe("Kanıt tutmuyor: işlem bu blokta değil");
    expect(node.rest.output).not.toHaveBeenCalled();
    expect(await checkSellerProof("nope", node)).toEqual({ state: "not-a-proof" });
    expect(sellerProofText({ state: "not-a-proof" })).toBe("Bu bir bilet kanıtı dosyası değil");
    expect(sellerProofText({ state: "bad-block" })).toBe("Kanıt tutmuyor: blok başlığı ya da iş kanıtı bozuk");
    expect(sellerProofText({ state: "bad-chain", failedAt: 117 })).toBe("Kanıt tutmuyor: üstteki blok 117 zincire uymuyor");
    expect(sellerProofText({ state: "malformed" })).toBe("Kanıt dosyası eksik ya da bozuk");
  });

  it("reads the same proof from the seller's QR code", async () => {
    const { bundle } = await proofText();
    const node = nodeAnswering(UNSPENT);
    const result = await checkSellerProof(` ${encodeProofQr(bundle)}\n`, node);
    expect(result).toMatchObject({ state: "valid", height: 116, confirmations: 2, now: { state: "unspent" } });
    expect(node.rest.output).toHaveBeenCalledWith(OUTPOINT);
    expect(await checkSellerProof("CTP1:NOT-A-PROOF", node)).toEqual({ state: "not-a-proof" });
  });
});

describe("BundleCheck", () => {
  async function choose(text) {
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Kanıt dosyası (.json)"), {
        target: { files: [{ name: "kanit.json", text: async () => text }] },
      });
    });
    await waitFor(() => expect(screen.queryByText("Denetleniyor…")).toBeNull());
  }

  it("shows a good proof politely and a bad one as an alert", async () => {
    const { text } = await proofText();
    render(
      <WalletNode.Provider value={nodeAnswering(UNSPENT)}>
        <BundleCheck />
      </WalletNode.Provider>,
    );
    await choose(text);
    const status = screen.getByRole("status");
    expect(status.dataset.state).toBe("ok");
    expect(status.textContent).toContain("bilet hâlâ bu çıktıda, harcanmamış");
    expect((await axe.run(document.body, { rules: { region: { enabled: false } } })).violations).toEqual([]);
    cleanup();

    render(
      <WalletNode.Provider value={nodeAnswering(async () => ({ unspent: false, tip: 120 }))}>
        <BundleCheck />
      </WalletNode.Provider>,
    );
    await choose(text);
    expect(screen.getByRole("alert").dataset.state).toBe("warning");
  });

  describe("scanning the seller's QR", () => {
    let play;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    });
    afterEach(() => {
      vi.useRealTimers();
      play.mockRestore();
    });

    it("checks the proof the camera reads and turns the camera off", async () => {
      const { bundle } = await proofText();
      const track = { stop: vi.fn() };
      let frame = null;
      const cameraProps = {
        mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
        secureContext: true,
        scannerProps: { capture: () => frame, decode: (text) => text, intervalMs: 100 },
      };
      render(
        <WalletNode.Provider value={nodeAnswering(UNSPENT)}>
          <BundleCheck cameraProps={cameraProps} />
        </WalletNode.Provider>,
      );
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kanıt QR'ını okut" })));
      expect(screen.getByLabelText("Bilet kanıtı QR tarayıcı")).toBeTruthy();
      frame = encodeProofQr(bundle);
      await act(() => vi.advanceTimersByTimeAsync(100));
      vi.useRealTimers();
      await waitFor(() => expect(screen.getByRole("status").dataset.state).toBe("ok"));
      expect(track.stop).toHaveBeenCalled();
      expect(screen.queryByLabelText("Bilet kanıtı QR tarayıcı")).toBeNull();
    });

    it("explains a refused camera and closes the scanner", async () => {
      const denied = Object.assign(new Error("no"), { name: "NotAllowedError" });
      const cameraProps = { mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(denied) }, secureContext: true };
      render(<BundleCheck cameraProps={cameraProps} />);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kanıt QR'ını okut" })));
      expect(screen.getByText(/kanıt dosyasını isteyebilirsiniz/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Taramayı kapat" }));
      expect(screen.getByRole("button", { name: "Kanıt QR'ını okut" })).toBeTruthy();
    });
  });
});
