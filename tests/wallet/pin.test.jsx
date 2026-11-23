// @vitest-environment jsdom
// WALLET-03: the recovery phrase sealed with a PIN, unlocking, wrong PINs and the
// migration of wallets stored in plain text before.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/wallet/src/App.jsx";
import { signWithWallet } from "../../apps/wallet/src/gate/gateMessage.js";
import {
  FREE_ATTEMPTS,
  PBKDF2_ITERATIONS,
  WrongPinError,
  openPhrase,
  pinDelayMs,
  pinProblem,
  sealPhrase,
} from "../../apps/wallet/src/keys/pin.js";
import { LEGACY_VERSION, RECORD_VERSION, openWalletStore } from "../../apps/wallet/src/keys/storage.js";
import { useWallet } from "../../apps/wallet/src/keys/useWallet.js";
import {
  PinRuleError,
  PinWaitError,
  createWallet,
  protectWallet,
  unlockWallet,
  unlockedStore,
} from "../../apps/wallet/src/keys/wallet.js";

afterEach(cleanup);

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const KEY = "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319";
const PIN = "482915";
const FAST = { iterations: 1000 };
const SLOW = { timeout: 10_000 };
const NOW = () => new Date("2027-05-14T18:00:00Z");
const api = { listTickets: async () => [], getEvent: async () => null };

async function store(indexedDB = new IDBFactory()) {
  return openWalletStore({ indexedDB });
}

describe("PIN rules", () => {
  it.each([
    ["482915", null],
    ["48291573", null],
    ["12345", "format"],
    ["1234567890123", "format"],
    ["48a915", "format"],
    [482915, "format"],
    ["000000", "weak"],
    ["123456", "weak"],
    ["654321", "weak"],
    ["234567", "weak"],
  ])("%s -> %s", (pin, problem) => {
    expect(pinProblem(pin)).toBe(problem);
  });

  it("waits longer after each wrong PIN past the free ones", () => {
    expect(pinDelayMs(FREE_ATTEMPTS - 1)).toBe(0);
    expect(pinDelayMs(FREE_ATTEMPTS)).toBe(30_000);
    expect(pinDelayMs(FREE_ATTEMPTS + 1)).toBe(60_000);
    expect(pinDelayMs(FREE_ATTEMPTS + 20)).toBe(60 * 60 * 1000);
  });
});

describe("sealing", () => {
  it("round-trips and uses fresh salt and IV each time", async () => {
    const a = await sealPhrase(PHRASE, PIN, KEY, FAST);
    const b = await sealPhrase(PHRASE, PIN, KEY, FAST);
    expect(a).toMatchObject({ alg: "AES-256-GCM", kdf: "PBKDF2-SHA256", iterations: 1000 });
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(JSON.stringify(a)).not.toContain("abandon");
    expect(await openPhrase(a, PIN, KEY)).toBe(PHRASE);
    expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(600_000); // OWASP 2023 for PBKDF2-SHA256
  });

  it("refuses a wrong PIN, a changed record and another wallet's key alike", async () => {
    const sealed = await sealPhrase(PHRASE, PIN, KEY, FAST);
    await expect(openPhrase(sealed, "482916", KEY)).rejects.toBeInstanceOf(WrongPinError);
    const flipped = atob(sealed.data);
    const tampered = { ...sealed, data: btoa(String.fromCharCode(flipped.charCodeAt(0) ^ 1) + flipped.slice(1)) };
    await expect(openPhrase(tampered, PIN, KEY)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openPhrase(sealed, PIN, "03" + KEY.slice(2))).rejects.toBeInstanceOf(WrongPinError);
    await expect(openPhrase({ ...sealed, iterations: 10 }, PIN, KEY)).rejects.toBeInstanceOf(WrongPinError);
  });

  it("will not seal with a weak PIN or too few iterations", async () => {
    await expect(sealPhrase(PHRASE, "111111", KEY, FAST)).rejects.toThrow(/weak/);
    await expect(sealPhrase(PHRASE, PIN, KEY, { iterations: 10 })).rejects.toThrow(/iterations/);
  });
});

describe("sealed wallet record", () => {
  it("keeps no plain phrase and cannot be edited into one", async () => {
    const db = await store();
    const wallet = await createWallet(db, { mnemonic: PHRASE, pin: PIN, pinOptions: FAST, now: NOW });
    expect(wallet).toMatchObject({ publicKey: KEY, encrypted: true });
    const record = await db.load();
    expect(record.version).toBe(RECORD_VERSION);
    expect(record.mnemonic).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain("abandon");
    await expect(db.update({ mnemonic: PHRASE })).rejects.toThrow(/cannot be changed/);
    await expect(db.update({ sealed: record.sealed })).rejects.toThrow(/cannot be changed/);
    await expect(createWallet(db, { mnemonic: PHRASE, pin: "000000" })).rejects.toBeInstanceOf(PinRuleError);
  });

  it("unlocks with the PIN; wrong PINs are counted across restarts and then make it wait", async () => {
    const indexedDB = new IDBFactory();
    let db = await store(indexedDB);
    await createWallet(db, { mnemonic: PHRASE, pin: PIN, pinOptions: FAST, now: NOW });
    expect(await unlockWallet(db, PIN, { now: NOW })).toBe(PHRASE);

    let clock = Date.parse("2027-05-14T18:00:00Z");
    const now = () => new Date(clock);
    for (let i = 1; i < FREE_ATTEMPTS; i += 1) {
      const error = await unlockWallet(db, "999999", { now }).catch((e) => e);
      expect(error).toBeInstanceOf(WrongPinError);
      expect(error).toMatchObject({ failedPins: i, waitUntil: null });
    }
    db.close();
    db = await store(indexedDB); // a reload does not reset the count
    const fifth = await unlockWallet(db, "999999", { now }).catch((e) => e);
    expect(fifth.waitUntil).toBe(clock + 30_000);
    const early = await unlockWallet(db, PIN, { now }).catch((e) => e);
    expect(early).toBeInstanceOf(PinWaitError); // even the right PIN waits
    clock += 30_000;
    expect(await unlockWallet(db, PIN, { now })).toBe(PHRASE);
    expect(await db.load()).toMatchObject({ failedPins: 0, pinLockedUntil: null });
  });

  it("signs exactly like the plain wallet once unlocked", async () => {
    const sealedDb = await store();
    await createWallet(sealedDb, { mnemonic: PHRASE, pin: PIN, pinOptions: FAST, now: NOW });
    const plainDb = await store();
    await createWallet(plainDb, { mnemonic: PHRASE, now: NOW });
    const at = Date.parse("2027-05-14T18:00:05Z");
    const challenge = {
      v: 1,
      type: "gate-challenge",
      event_id: "spring-fest-2027",
      gate_id: "north-1",
      nonce: "ab".repeat(32),
      issued_at: at / 1000 - 5,
      expires_at: at / 1000 + 55,
    };
    const ticket = { id: `${"cd".repeat(32)}:0`, outpoint: `${"cd".repeat(32)}:0` };
    const phrase = await unlockWallet(sealedDb, PIN);
    const fromSealed = await signWithWallet(unlockedStore(sealedDb, phrase), challenge, ticket, { now: () => at });
    const fromPlain = await signWithWallet(plainDb, challenge, ticket, { now: () => at });
    expect(fromSealed).toEqual(fromPlain);
    expect(fromSealed.pubkey).toBe(KEY);
  });
});

describe("migration of a plain wallet", () => {
  it("seals the phrase in one write and keeps the key", async () => {
    const db = await store();
    await createWallet(db, { mnemonic: PHRASE, now: NOW, backedUp: true });
    expect((await db.load()).version).toBe(LEGACY_VERSION);
    await expect(protectWallet(db, "123456", { pinOptions: FAST })).rejects.toBeInstanceOf(PinRuleError);
    expect((await db.load()).mnemonic).toBe(PHRASE); // untouched after a refused PIN
    const wallet = await protectWallet(db, PIN, { pinOptions: FAST });
    expect(wallet).toMatchObject({ publicKey: KEY, encrypted: true, backedUpAt: "2027-05-14T18:00:00.000Z" });
    const record = await db.load();
    expect(record.mnemonic).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain("abandon");
    expect(await unlockWallet(db, PIN)).toBe(PHRASE);
    expect(await protectWallet(db, "731864", { pinOptions: FAST })).toMatchObject({ encrypted: true });
    expect(await unlockWallet(db, PIN)).toBe(PHRASE); // a second protect changes nothing
  });

  it("leaves the plain wallet usable when writing the sealed one fails", async () => {
    const db = await store();
    await createWallet(db, { mnemonic: PHRASE, now: NOW });
    db.protect = vi.fn().mockRejectedValue(new Error("quota"));
    await expect(protectWallet(db, PIN, { pinOptions: FAST })).rejects.toThrow("quota");
    expect((await db.load()).mnemonic).toBe(PHRASE);
  });
});

describe("screens", () => {
  function options(indexedDB) {
    return {
      openStore: () => openWalletStore({ indexedDB }),
      storage: { persist: vi.fn().mockResolvedValue(true) },
      now: NOW,
      pinOptions: FAST,
    };
  }

  async function seedSealed(indexedDB) {
    const db = await store(indexedDB);
    await createWallet(db, { mnemonic: PHRASE, pin: PIN, pinOptions: FAST, now: NOW, backedUp: true });
    db.close();
  }

  async function typePin(pin) {
    fireEvent.change(screen.getByLabelText("PIN"), { target: { value: pin } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Aç" })));
  }

  it("asks for the PIN, says when it is wrong, opens and locks again", async () => {
    const indexedDB = new IDBFactory();
    await seedSealed(indexedDB);
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan kilitli" });
    expect(document.querySelector(".wallet__key")).toBeNull();
    await typePin("999999");
    expect(await screen.findByText("PIN yanlış.", {}, SLOW)).toBeTruthy();
    await typePin(PIN);
    await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
    expect(document.querySelector(".wallet__key").textContent).toBe(KEY);
    expect(screen.queryByText(/şifresiz duruyor/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kilitle" }));
    expect(screen.getByRole("heading", { name: "Cüzdan kilitli" })).toBeTruthy();
  });

  it("makes the holder wait after too many wrong PINs", async () => {
    const indexedDB = new IDBFactory();
    await seedSealed(indexedDB);
    const db = await store(indexedDB);
    await db.update({ failedPins: FREE_ATTEMPTS, pinLockedUntil: "2099-01-01T00:00:00.000Z" });
    db.close();
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan kilitli" });
    await typePin(PIN);
    expect(await screen.findByText(/Çok fazla yanlış deneme\. \d+ dakika sonra/, {}, SLOW)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Aç" }).disabled).toBe(true);
  });

  it("a forgotten PIN removes the wallet after a warning, for a restore with the words", async () => {
    const indexedDB = new IDBFactory();
    await seedSealed(indexedDB);
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan kilitli" });
    fireEvent.click(screen.getByRole("button", { name: "PIN'i unuttum" }));
    fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    fireEvent.click(screen.getByRole("button", { name: "PIN'i unuttum" }));
    expect(screen.getByText(/Kelimeleriniz yanınızda değilse silmeyin/)).toBeTruthy();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Cüzdanı sil, kelimelerle geri yükleyeceğim" })),
    );
    await screen.findByRole("heading", { name: "Cüzdan oluştur" });
    const db = await store(indexedDB);
    expect(await db.load()).toBeNull();
  });

  it("offers a plain wallet the PIN, and after it the wallet opens locked", async () => {
    const indexedDB = new IDBFactory();
    const db = await store(indexedDB);
    await createWallet(db, { mnemonic: PHRASE, now: NOW, backedUp: true });
    db.close();
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByText("Kurtarma kelimeleriniz şifresiz duruyor.");
    expect(document.querySelector(".wallet__key").textContent).toBe(KEY); // still usable meanwhile
    fireEvent.change(screen.getByLabelText("PIN"), { target: { value: PIN } });
    fireEvent.change(screen.getByLabelText("PIN (tekrar)"), { target: { value: PIN } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "PIN ile koru" })));
    await waitFor(() => expect(screen.queryByText("Kurtarma kelimeleriniz şifresiz duruyor.")).toBeNull(), SLOW);
    expect(screen.getByRole("button", { name: "Kilitle" })).toBeTruthy();
    cleanup();
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan kilitli" });
  });

  it("the hook refuses to sign while a sealed wallet is locked", async () => {
    const indexedDB = new IDBFactory();
    await seedSealed(indexedDB);
    const walletOptions = options(indexedDB); // one openStore: a new one each render reopens the store
    const { result } = renderHook(() => useWallet(walletOptions));
    await waitFor(() => expect(result.current.status).toBe("locked"));
    await expect(result.current.signTransfer({}, {})).rejects.toThrow(/locked/);
  });
});
