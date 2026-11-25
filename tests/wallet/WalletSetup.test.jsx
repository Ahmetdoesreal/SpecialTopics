// @vitest-environment jsdom
// WALLET-01: first-run wallet creation screen.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/wallet/src/App.jsx";
import { openPhrase } from "../../apps/wallet/src/keys/pin.js";
import { openWalletStore } from "../../apps/wallet/src/keys/storage.js";

afterEach(cleanup);

// Creating a wallet derives the key (BIP39 PBKDF2); allow for a loaded test machine.
const SLOW = { timeout: 10_000 };

// No tickets and no network: the ticket list (WALLET-04) is covered in tickets.test.jsx.
const api = { listTickets: async () => [], getEvent: async () => null };

function options(indexedDB = new IDBFactory(), extra = {}) {
  return {
    openStore: () => openWalletStore({ indexedDB }),
    storage: { persist: vi.fn().mockResolvedValue(true) },
    now: () => new Date("2027-05-01T10:00:00Z"),
    pinOptions: { iterations: 1000 }, // PBKDF2 at full cost is for real devices
    ...extra,
  };
}

const PIN = "482915";

/** "Cüzdan oluştur", then the PIN step (WALLET-03). */
async function createViaUi(pin = PIN) {
  fireEvent.click(screen.getByRole("button", { name: "Cüzdan oluştur" }));
  fireEvent.change(screen.getByLabelText("PIN"), { target: { value: pin } });
  fireEvent.change(screen.getByLabelText("PIN (tekrar)"), { target: { value: pin } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Cüzdanı oluştur" }));
  });
}

/** A sealed wallet starts locked after a reload. */
async function unlockViaUi(pin = PIN) {
  await screen.findByRole("heading", { name: "Cüzdan kilitli" });
  fireEvent.change(screen.getByLabelText("PIN"), { target: { value: pin } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Aç" }));
  });
  // WebCrypto runs off the JS thread: wait for the result, not just for act().
  await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
}

async function renderApp(walletOptions, clipboard) {
  // Stable options object: useWallet reopens the store when openStore changes.
  const result = render(<App walletOptions={walletOptions} clipboard={clipboard} api={api} />);
  await screen.findByRole("heading", { name: /Cüzdan oluştur|Bilet anahtarınız|Cüzdan kilitli/ });
  return result;
}

describe("WalletSetup", () => {
  it("shows the unencrypted/signet warning before creating a wallet", async () => {
    render(<App walletOptions={options()} api={api} />);
    expect(screen.getByRole("status").textContent).toMatch(/yükleniyor/);
    await screen.findByRole("heading", { name: "Cüzdan oluştur" });
    expect(screen.getByRole("alert").textContent).toMatch(/PIN.*şifrelenerek saklanır/);
    expect(screen.getByRole("alert").textContent).toMatch(/signet/);
  });

  it("creates a wallet, shows its key as QR and text, and keeps it after reload", async () => {
    const indexedDB = new IDBFactory();
    const walletOptions = options(indexedDB);
    await renderApp(walletOptions);
    await createViaUi();
    await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
    const key = document.querySelector(".wallet__key").textContent;
    expect(key).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(screen.getByRole("img", { name: "Bilet anahtarı QR kodu" })).toBeTruthy();
    expect(walletOptions.storage.persist).toHaveBeenCalledOnce();

    // The recovery phrase must never reach the DOM (backup screen is WALLET-02), and
    // is stored only sealed with the PIN (WALLET-03).
    const store = await openWalletStore({ indexedDB });
    const record = await store.load();
    store.close();
    expect(record.mnemonic).toBeUndefined();
    const mnemonic = await openPhrase(record.sealed, PIN, record.publicKey);
    // Look for consecutive word pairs: a single common word ("true", "son") can occur
    // in the record or the page by chance, two in the phrase's order cannot.
    const words = mnemonic.split(" ");
    const stored = JSON.stringify(record);
    for (let i = 0; i + 1 < words.length; i += 1) {
      const pair = new RegExp(`\\b${words[i]}\\W+${words[i + 1]}\\b`);
      expect(document.body.textContent).not.toMatch(pair);
      expect(stored).not.toMatch(pair);
    }

    cleanup();
    await renderApp(options(indexedDB));
    expect(screen.queryByRole("button", { name: "Cüzdan oluştur" })).toBeNull();
    await unlockViaUi();
    expect(document.querySelector(".wallet__key").textContent).toBe(key);
  });

  it("copies the key and announces it", async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    const indexedDB = new IDBFactory();
    await renderApp(options(indexedDB));
    await createViaUi();
    await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
    cleanup();
    await renderApp(options(indexedDB), clipboard);
    await unlockViaUi();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Anahtarı kopyala" }));
    });
    const key = document.querySelector(".wallet__key").textContent;
    expect(clipboard.writeText).toHaveBeenCalledWith(key);
    expect(screen.getByText("Anahtar kopyalandı.")).toBeTruthy();
  });

  it("announces a failed copy", async () => {
    const clipboard = { writeText: vi.fn().mockRejectedValue(new Error("no")) };
    const indexedDB = new IDBFactory();
    const store = await openWalletStore({ indexedDB });
    await store.create({
      network: "signet",
      path: "m/84'/1'/0'/0/0",
      publicKey: "02".padEnd(66, "a"),
      mnemonic: "x",
      encrypted: false,
      createdAt: "2027-05-01T10:00:00.000Z",
    });
    store.close();
    await renderApp(options(indexedDB), clipboard);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Anahtarı kopyala" }));
    });
    expect(screen.getByText("Kopyalanamadı.")).toBeTruthy();
  });

  it("hides the copy button without a clipboard", async () => {
    const indexedDB = new IDBFactory();
    await renderApp(options(indexedDB));
    await createViaUi();
    await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
    expect(screen.queryByRole("button", { name: "Anahtarı kopyala" })).toBeNull();
  });

  it("explains when storage is unavailable", async () => {
    const walletOptions = options(undefined, {
      openStore: () => openWalletStore({ indexedDB: null }),
    });
    render(<App walletOptions={walletOptions} api={api} />);
    await screen.findByText("Cüzdan kullanılamıyor.");
    expect(screen.getByRole("button", { name: "Cüzdan oluştur" }).disabled).toBe(true);
  });

  it("shows an error when saving fails", async () => {
    const failing = {
      load: async () => null,
      create: async () => {
        throw new Error("quota");
      },
      close: vi.fn(),
    };
    await renderApp(options(undefined, { openStore: async () => failing }));
    await createViaUi();
    expect(await screen.findByText("Cüzdan kullanılamıyor.", {}, SLOW)).toBeTruthy();
  });

  it("closes the store on unmount", async () => {
    const store = { load: async () => null, close: vi.fn() };
    const { unmount } = await renderApp(options(undefined, { openStore: async () => store }));
    unmount();
    expect(store.close).toHaveBeenCalledOnce();
  });
});
