// @vitest-environment jsdom
// WALLET-16: a ticket's proof, read from the wallet's own node: where the output
// is, how deep, and what the stub says when the node does not know it or is down.
import { act, cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TicketProof,
  WalletNode,
  proofText,
  scriptKind,
  verifyCommand,
} from "../../apps/wallet/src/chain/TicketProof.jsx";

afterEach(cleanup);

const OUTPOINT = `${"cd".repeat(32)}:1`;
const MINED = { unspent: true, tip: 118, height: 116, confirmations: 3, scriptHex: "0020ab", valueSats: 1000 };

function renderProof(output, name = "campus") {
  const node = output === null ? null : { name, rest: { output: vi.fn(output) } };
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
