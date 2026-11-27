// @vitest-environment jsdom
// WALLET-07: read the gate's challenge QR, sign it in the v1 format, show the response QR.
import { secp256k1 } from "@noble/curves/secp256k1";
import { hexToBytes } from "@noble/hashes/utils";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix } from "../../packages/ui/src/index.js";
import { App } from "../../apps/wallet/src/App.jsx";
import { GateCheckIn } from "../../apps/wallet/src/gate/GateCheckIn.jsx";
import {
  GATE_TAG,
  buildMessage,
  messageDigest,
  parseChallenge,
  signGateResponse,
  signWithWallet,
} from "../../apps/wallet/src/gate/gateMessage.js";
import { deriveHolderKey } from "../../apps/wallet/src/keys/keys.js";
import { openWalletStore } from "../../apps/wallet/src/keys/storage.js";
import { createWallet } from "../../apps/wallet/src/keys/wallet.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => JSON.parse(readFileSync(resolve(here, "../../contracts", rel), "utf8"));
const vectors = read("test-vectors/gate-v1.json");
const VALID = vectors.valid[0];
const CHALLENGE = VALID.challenge;
// The phone's clock 10 s after the gate issued the vector's challenge.
const AT = { now: () => (CHALLENGE.issued_at + 10) * 1000 };
const TICKET = { id: VALID.response.ticket_id, outpoint: VALID.response.outpoint, event_id: CHALLENGE.event_id };
// A fixed recovery phrase so the derived key is the same on every run.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

afterEach(cleanup);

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

describe("gate message v1 (wallet side)", () => {
  it("uses the contract's domain tag", () => {
    expect(GATE_TAG).toBe(vectors.tag);
  });

  it.each(vectors.valid.map((v) => [v.description, v]))("reproduces the vector: %s", (_name, vector) => {
    const { response } = vector;
    expect(Buffer.from(buildMessage(response)).toString("hex")).toBe(vector.message_hex);
    expect(Buffer.from(messageDigest(response)).toString("hex")).toBe(vector.digest_hex);
    const signed = signGateResponse(
      vector.challenge,
      { id: response.ticket_id, outpoint: response.outpoint },
      hexToBytes(vector.privkey_test_only),
    );
    expect(signed).toEqual(response);
  });

  it("always signs with low S and verifies with the response's own key", () => {
    for (let n = 1; n <= 20; n += 1) {
      const key = secp256k1.utils.randomPrivateKey();
      const challenge = { ...CHALLENGE, nonce: n.toString(16).padStart(64, "0") };
      const response = signGateResponse(challenge, TICKET, key);
      const sig = secp256k1.Signature.fromCompact(response.sig);
      expect(sig.hasHighS()).toBe(false);
      expect(secp256k1.verify(response.sig, messageDigest(response), response.pubkey)).toBe(true);
    }
  });

  it("refuses malformed ticket ids instead of signing them", () => {
    expect(() => signGateResponse(CHALLENGE, { ...TICKET, outpoint: "x" }, hexToBytes(VALID.privkey_test_only))).toThrow();
  });

  it.each([
    ["not_json", "hello"],
    ["not_challenge", "[]"],
    ["not_challenge", JSON.stringify(VALID.response)],
    ["not_challenge", JSON.stringify({ ...CHALLENGE, gate_id: "north 1" })],
    ["not_challenge", JSON.stringify({ ...CHALLENGE, nonce: "AB".repeat(32) })],
    ["not_challenge", JSON.stringify({ ...CHALLENGE, issued_at: "1767225600" })],
    ["not_challenge", JSON.stringify({ ...CHALLENGE, extra: 1 })],
  ])("parseChallenge rejects %s", (reason, text) => {
    expect(parseChallenge(text)).toEqual({ ok: false, reason });
  });

  it("parseChallenge accepts the contract challenge", () => {
    expect(parseChallenge(JSON.stringify(CHALLENGE))).toEqual({ ok: true, challenge: CHALLENGE });
  });

  it("signs with the stored wallet key and wipes nothing it should keep", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    const wallet = await createWallet(store, { mnemonic: PHRASE });
    const response = await signWithWallet(store, CHALLENGE, TICKET, AT);
    expect(response.pubkey).toBe(wallet.publicKey);
    expect(secp256k1.verify(response.sig, messageDigest(response), response.pubkey)).toBe(true);
    // Deterministic: same key, same challenge, same signature.
    expect((await signWithWallet(store, CHALLENGE, TICKET, AT)).sig).toBe(response.sig);
    const { privateKey } = await deriveHolderKey(PHRASE);
    expect(signGateResponse(CHALLENGE, TICKET, privateKey)).toEqual(response);
    store.close();
  });

  it("will not sign without a wallet", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await expect(signWithWallet(store, CHALLENGE, TICKET, AT)).rejects.toThrow(/no wallet/);
    store.close();
  });
});

describe("GateCheckIn", () => {
  let play;
  let clock;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    clock = (CHALLENGE.issued_at + 10) * 1000;
  });
  afterEach(() => {
    vi.useRealTimers();
    play.mockRestore();
  });

  function setup({ sign, getUserMedia, secureContext = true } = {}) {
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] };
    let frame = null;
    const props = {
      ticket: TICKET,
      sign: sign ?? vi.fn(async (challenge, ticket) => signGateResponse(challenge, ticket, hexToBytes(VALID.privkey_test_only))),
      onClose: vi.fn(),
      now: () => clock,
      cameraProps: {
        mediaDevices: { getUserMedia: getUserMedia ?? vi.fn().mockResolvedValue(stream) },
        secureContext,
        scannerProps: { capture: () => frame, intervalMs: 100, cooldownMs: 10_000 },
      },
    };
    return { props, track, show: (text) => (frame = toImageData(qrMatrix(text))) };
  }

  async function mount(props) {
    const utils = render(<GateCheckIn {...props} />);
    await act(async () => {});
    return utils;
  }

  const scan = () => act(() => vi.advanceTimersByTimeAsync(100));
  const payload = () => JSON.parse(document.querySelector("[data-payload]").dataset.payload);

  it("scans the challenge, signs it and shows the response QR", async () => {
    const { props, track, show } = setup();
    await mount(props);
    expect(props.cameraProps.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    show(JSON.stringify(CHALLENGE));
    await scan();
    expect(props.sign).toHaveBeenCalledWith(CHALLENGE, TICKET);
    expect(payload()).toEqual(VALID.response);
    expect(screen.getByRole("img", { name: "Giriş yanıtı QR kodu" })).toBeTruthy();
    expect(screen.getByText("Kalan süre: 50 sn")).toBeTruthy();
    expect(track.stop).toHaveBeenCalled(); // camera off while showing the answer
    fireEvent.click(screen.getByRole("button", { name: "Tamam" }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it("shows the compact answer in the QR (GATE-06)", async () => {
    const { props, show } = setup();
    await mount(props);
    show(JSON.stringify(CHALLENGE));
    await scan();
    const shown = document.querySelector("[data-qr]").dataset.qr;
    const vector = vectors.compact.find((c) => c.valid_index === vectors.valid.indexOf(VALID));
    expect(shown).toBe(vector.qr_text);
    expect(shown.startsWith("CTG1:")).toBe(true);
    // The drawn code is the 57-module one: 57 + 2 * 4 modules of SVG viewBox.
    const svg = screen.getByRole("img", { name: "Giriş yanıtı QR kodu" });
    expect(svg.getAttribute("viewBox")).toBe("0 0 65 65");
  });

  it("counts down and asks for a new QR when the challenge expires", async () => {
    const { props, show } = setup();
    await mount(props);
    show(JSON.stringify(CHALLENGE));
    await scan();
    clock = CHALLENGE.expires_at * 1000;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("Kapı QR'ının süresi doldu.")).toBeTruthy();
    expect(screen.queryByRole("img", { name: "Giriş yanıtı QR kodu" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yeniden okut" })));
    expect(props.cameraProps.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("ignores QR codes that are not gate challenges", async () => {
    const { props, show } = setup();
    await mount(props);
    show(JSON.stringify(VALID.response));
    await scan();
    expect(props.sign).not.toHaveBeenCalled();
    expect(screen.getByText(/Bu bir kapı QR'ı değil/)).toBeTruthy();
  });

  it("refuses a challenge from another event's gate", async () => {
    const { props, show } = setup();
    await mount(props);
    show(JSON.stringify({ ...CHALLENGE, event_id: "other-event" }));
    await scan();
    expect(props.sign).not.toHaveBeenCalled();
    expect(screen.getByText(/başka bir etkinliğin/)).toBeTruthy();
  });

  it("reports a signing failure and keeps scanning", async () => {
    const { props, show } = setup({ sign: vi.fn().mockRejectedValue(new Error("locked")) });
    await mount(props);
    show(JSON.stringify(CHALLENGE));
    await scan();
    expect(screen.getByText(/imzalanamadı/)).toBeTruthy();
    expect(document.querySelector("[data-payload]")).toBeNull();
  });

  // WALLET-08: version and time rules are checked before anything is signed.
  it.each([
    ["an expired challenge", () => ({ ...CHALLENGE }), CHALLENGE.expires_at + 1, /süresi dolmuş/],
    ["a newer format version", () => ({ ...CHALLENGE, v: 2 }), null, /yeni bir sürümde/],
    ["a window over 120 s", () => ({ ...CHALLENGE, expires_at: CHALLENGE.issued_at + 121 }), null, /120 sn/],
    ["a window that ends before it starts", () => ({ ...CHALLENGE, expires_at: CHALLENGE.issued_at }), null, /120 sn/],
    ["a phone clock far behind the gate", () => ({ ...CHALLENGE }), CHALLENGE.issued_at - 301, /saati yanlış/],
  ])("refuses %s without signing", async (_name, make, at, text) => {
    const { props, show } = setup();
    if (at !== null) clock = at * 1000;
    await mount(props);
    show(JSON.stringify(make()));
    await scan();
    expect(props.sign).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(text);
    expect(document.querySelector("[data-payload]")).toBeNull();
  });

  it("accepts the last second of a challenge and a gate clock slightly ahead", async () => {
    for (const at of [CHALLENGE.expires_at, CHALLENGE.issued_at - 300]) {
      const { props, show } = setup();
      clock = at * 1000;
      const { unmount } = await mount(props);
      show(JSON.stringify(CHALLENGE));
      await scan();
      expect(props.sign).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("names the reason when the wallet refuses at signing time", async () => {
    const refused = Object.assign(new Error("gate challenge refused"), { reason: "challenge_expired" });
    const { props, show } = setup({ sign: vi.fn().mockRejectedValue(refused) });
    await mount(props);
    show(JSON.stringify(CHALLENGE));
    await scan();
    expect(screen.getByRole("alert").textContent).toMatch(/süresi dolmuş/);
  });

  it.each([
    [{ secureContext: false }, /HTTPS/],
    [{ getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error("no"), { name: "NotAllowedError" })) }, /izni verilmedi/],
    [{ getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error("no"), { name: "NotFoundError" })) }, /kamera bulunamadı/],
  ])("explains camera problems (%#)", async (options, text) => {
    const { props } = setup(options);
    await mount(props);
    expect(screen.getByRole("alert").textContent).toMatch(text);
    expect(screen.getByRole("button", { name: "Tekrar dene" })).toBeTruthy();
  });

  it("stops the camera when closed", async () => {
    const { props, track } = setup();
    const { unmount } = await mount(props);
    unmount();
    expect(track.stop).toHaveBeenCalled();
  });
});

describe("wallet app check-in", () => {
  it("offers check-in only for usable tickets and signs with the wallet's own key", async () => {
    const indexedDB = new IDBFactory();
    const store = await openWalletStore({ indexedDB });
    const wallet = await createWallet(store, { mnemonic: PHRASE });
    store.close();
    const tickets = [
      { id: TICKET.id, event_id: TICKET.event_id, outpoint: TICKET.outpoint, status: "assigned", holder_pubkey: wallet.publicKey, transfer_count: 0, checked_in_at: null },
      { id: `${"cd".repeat(32)}:1`, event_id: TICKET.event_id, outpoint: `${"cd".repeat(32)}:1`, status: "used", holder_pubkey: wallet.publicKey, transfer_count: 0, checked_in_at: "2027-01-01T00:00:00Z" },
    ];
    const api = { listTickets: vi.fn().mockResolvedValue(tickets), getEvent: vi.fn().mockRejectedValue(new Error("offline")) };
    const getUserMedia = vi.fn(() => new Promise(() => {})); // camera never answers: only the flow matters here
    render(
      <App
        api={api}
        walletOptions={{ openStore: () => openWalletStore({ indexedDB }) }}
        cameraProps={{ mediaDevices: { getUserMedia }, secureContext: true }}
      />,
    );
    const buttons = await screen.findAllByRole("button", { name: "Kapıda göster" }, { timeout: 10_000 });
    expect(buttons).toHaveLength(1);
    await act(async () => fireEvent.click(buttons[0]));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    expect(screen.getByRole("heading", { name: /Kapıda giriş/ })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Vazgeç" })));
    expect(screen.getByRole("heading", { name: "Biletlerim" })).toBeTruthy();
  }, 20_000);
});
