// @vitest-environment jsdom
// WALLET-02: show the recovery words, confirm three of them, restore from words.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../apps/wallet/src/App.jsx";
import {
  challengePassed,
  checkChallenge,
  checkRestorePhrase,
  pickChallenge,
  randomIndex,
  restoreErrorText,
  suggestWords,
} from "../../apps/wallet/src/keys/backup.js";
import { openWalletStore, WalletStorageError } from "../../apps/wallet/src/keys/storage.js";
import {
  confirmBackup,
  createWallet,
  loadWallet,
  readRecoveryPhrase,
  RestoreError,
  restoreWallet,
} from "../../apps/wallet/src/keys/wallet.js";

afterEach(cleanup);

const SLOW = { timeout: 10_000 };
const VECTOR = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const VECTOR_KEY = "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319";
const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const NOW = () => new Date("2027-05-01T10:00:00Z");

/** getRandomValues that returns the given numbers in turn. */
function scripted(...values) {
  let i = 0;
  return {
    getRandomValues(buffer) {
      buffer[0] = values[i++ % values.length];
      return buffer;
    },
  };
}

describe("backup word check", () => {
  it("picks distinct sorted positions without modulo bias", () => {
    expect(pickChallenge(12, { random: scripted(7, 7, 2, 11) })).toEqual([2, 7, 11]);
    // 2^32 - 1 is above the largest multiple of 12 below 2^32: rejected and redrawn.
    expect(randomIndex(12, scripted(2 ** 32 - 1, 5))).toBe(5);
    expect(pickChallenge(2, { random: scripted(0, 1) })).toEqual([0, 1]);
    const real = pickChallenge(24);
    expect(new Set(real).size).toBe(3);
    expect(real.every((index) => index >= 0 && index < 24)).toBe(true);
    expect(() => pickChallenge(0)).toThrow(RangeError);
  });

  it("checks answers case- and space-insensitively", () => {
    const result = checkChallenge(PHRASE, [0, 5, 11], { 0: " Legal ", 5: "sausage", 11: "yellow" });
    expect(result).toEqual({ 0: true, 5: true, 11: true });
    expect(challengePassed(result)).toBe(true);
    const wrong = checkChallenge(PHRASE, [0, 5, 11], { 0: "legal", 5: "winner" });
    expect(wrong).toEqual({ 0: true, 5: false, 11: false });
    expect(challengePassed(wrong)).toBe(false);
  });

  it("suggests wordlist words from a prefix", () => {
    expect(suggestWords("sau")).toEqual(["sauce", "sausage"]);
    expect(suggestWords("ab").length).toBe(4);
    expect(suggestWords("a")).toEqual([]);
  });
});

describe("restore phrase checks", () => {
  it("accepts a valid phrase in any case and spacing", () => {
    expect(checkRestorePhrase(`  ${PHRASE.toUpperCase().replaceAll(" ", "\n  ")} `)).toEqual({ ok: true, phrase: PHRASE });
  });

  it("names unknown words with their position", () => {
    const result = checkRestorePhrase(PHRASE.replace("sausage", "sausag"));
    expect(result).toEqual({ ok: false, reason: "unknown_words", words: [{ position: 6, word: "sausag" }] });
    expect(restoreErrorText(result)).toBe("Listede olmayan kelime: 6. “sausag”. Yazımı kontrol edin.");
  });

  it("reports the word count and a failed checksum", () => {
    const short = checkRestorePhrase(PHRASE.split(" ").slice(0, 11).join(" "));
    expect(short).toEqual({ ok: false, reason: "word_count", count: 11 });
    expect(restoreErrorText(short)).toMatch(/^11 kelime girildi/);
    const swapped = PHRASE.split(" ");
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    const checksum = checkRestorePhrase(swapped.join(" "));
    expect(checksum).toEqual({ ok: false, reason: "checksum" });
    expect(restoreErrorText(checksum)).toMatch(/sağlama tutmuyor/);
    expect(checkRestorePhrase("  ")).toEqual({ ok: false, reason: "empty" });
  });
});

describe("wallet backup state", () => {
  it("starts unbacked, records the confirmation and never changes the keys", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    const created = await createWallet(store, { mnemonic: VECTOR, now: NOW });
    expect(created.backedUpAt).toBeNull();
    expect(await readRecoveryPhrase(store)).toBe(VECTOR);
    const confirmed = await confirmBackup(store, { now: () => new Date("2027-05-02T09:00:00Z") });
    expect(confirmed).toMatchObject({ publicKey: VECTOR_KEY, backedUpAt: "2027-05-02T09:00:00.000Z" });
    expect((await loadWallet(store)).backedUpAt).toBe("2027-05-02T09:00:00.000Z");
    await expect(store.update({ mnemonic: PHRASE })).rejects.toThrow(WalletStorageError);
    await expect(store.update({ publicKey: "03".padEnd(66, "b") })).rejects.toThrow(WalletStorageError);
    store.close();
  });

  it("refuses to update a missing wallet", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await expect(store.update({ backedUpAt: "x" })).rejects.toThrow(/no wallet/);
    await expect(readRecoveryPhrase(store)).rejects.toThrow();
    store.close();
  });

  it("restores the same key from the words and counts it as backed up", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    const wallet = await restoreWallet(store, VECTOR.toUpperCase(), { now: NOW });
    expect(wallet).toMatchObject({ publicKey: VECTOR_KEY, backedUpAt: "2027-05-01T10:00:00.000Z" });
    await expect(restoreWallet(store, "abandon")).rejects.toBeInstanceOf(RestoreError);
    store.close();
  });
});

// --- Screens -------------------------------------------------------------------

const api = { listTickets: async () => [], getEvent: async () => null };

function options(indexedDB = new IDBFactory()) {
  return {
    openStore: () => openWalletStore({ indexedDB }),
    storage: { persist: vi.fn().mockResolvedValue(true) },
    now: NOW,
    pinOptions: { iterations: 1000 },
  };
}

async function seed(indexedDB, mnemonic = PHRASE) {
  const store = await openWalletStore({ indexedDB });
  await createWallet(store, { mnemonic, now: NOW });
  store.close();
}

const click = (name) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
const answer = (position, value) =>
  fireEvent.change(screen.getByLabelText(`${position}. kelime`), { target: { value } });

describe("backup screen", () => {
  it("reminds, shows the words in order and confirms three of them", async () => {
    const indexedDB = new IDBFactory();
    await seed(indexedDB);
    // Positions 1, 6 and 12 (0-based 0, 5, 11).
    render(<App walletOptions={options(indexedDB)} api={api} backupRandom={scripted(0, 5, 11)} />);
    await screen.findByText("Kurtarma kelimelerinizi yedekleyin.");
    expect(document.body.textContent).not.toMatch(/sausage/);

    await click("Şimdi yedekle");
    expect(screen.getByText(/Görevliler bu kelimeleri asla istemez/)).toBeTruthy();
    await click("Kelimeleri göster");
    const list = await screen.findByRole("list", { name: "Kurtarma kelimeleri" });
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual(PHRASE.split(" "));
    const next = screen.getByRole("button", { name: "Devam" });
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Kelimeleri sırasıyla kâğıda yazdım."));
    await click("Devam");

    // The words are hidden while asking for them.
    expect(screen.queryByRole("list", { name: "Kurtarma kelimeleri" })).toBeNull();
    answer(1, "legal");
    answer(6, "worth");
    answer(12, "yellow");
    await click("Doğrula");
    expect(screen.getByText("1 kelime yanlış.")).toBeTruthy();
    expect(screen.getByLabelText("6. kelime").getAttribute("aria-invalid")).toBe("true");

    answer(6, "Sausage");
    await click("Doğrula");
    await screen.findByText("Kurtarma kelimeleriniz doğrulandı.");
    await click("Tamam");
    expect(screen.queryByText("Kurtarma kelimelerinizi yedekleyin.")).toBeNull();
    expect(screen.getByText("Kurtarma kelimeleriniz yedeklendi.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/sausage/);

    const store = await openWalletStore({ indexedDB });
    expect((await store.load()).backedUpAt).toBe("2027-05-01T10:00:00.000Z");
    store.close();
  });

  it("can go back to the words from the check and postpone the backup", async () => {
    const indexedDB = new IDBFactory();
    await seed(indexedDB);
    render(<App walletOptions={options(indexedDB)} api={api} backupRandom={scripted(1, 2, 3)} />);
    await screen.findByText("Kurtarma kelimelerinizi yedekleyin.");
    await click("Şimdi yedekle");
    await click("Kelimeleri göster");
    await screen.findByRole("list", { name: "Kurtarma kelimeleri" });
    fireEvent.click(screen.getByLabelText("Kelimeleri sırasıyla kâğıda yazdım."));
    await click("Devam");
    expect(screen.getByLabelText("2. kelime")).toBeTruthy();
    await click("Kelimeleri yeniden göster");
    expect(screen.getByRole("list", { name: "Kurtarma kelimeleri" })).toBeTruthy();
    await click("Sonra yap");
    expect(screen.getByText("Kurtarma kelimelerinizi yedekleyin.")).toBeTruthy();
  });

  it("shows the words again without a check once backed up", async () => {
    const indexedDB = new IDBFactory();
    await seed(indexedDB);
    const store = await openWalletStore({ indexedDB });
    await confirmBackup(store, { now: NOW });
    store.close();
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByText("Kurtarma kelimeleriniz yedeklendi.");
    await click("Kelimeleri yeniden göster");
    await click("Kelimeleri göster");
    await screen.findByRole("list", { name: "Kurtarma kelimeleri" });
    expect(screen.queryByLabelText("Kelimeleri sırasıyla kâğıda yazdım.")).toBeNull();
    await click("Kapat");
    expect(screen.getByRole("heading", { name: "Bilet anahtarınız" })).toBeTruthy();
  });
});

describe("restore screen", () => {
  it("restores a wallet from typed words and shows its key", async () => {
    const indexedDB = new IDBFactory();
    render(<App walletOptions={options(indexedDB)} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan oluştur" });
    await click("Kelimelerle geri yükle");
    const words = screen.getByLabelText("Kurtarma kelimeleri");

    fireEvent.change(words, { target: { value: VECTOR.replace("about", "abuot") } });
    expect(screen.getByText(/12 kelime/)).toBeTruthy();
    await click("Geri yükle");
    expect(screen.getByText(/12\. “abuot”/)).toBeTruthy();
    expect(words.getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(words, { target: { value: VECTOR.replace("about", "abandon") } });
    await click("Geri yükle");
    expect(screen.getByText(/sağlama tutmuyor/)).toBeTruthy();
    expect(screen.queryByText(/Listede olmayan/)).toBeNull();

    fireEvent.change(words, { target: { value: VECTOR } });
    // WALLET-03: the restored words are sealed with a new PIN, asked on the same form.
    fireEvent.change(screen.getByLabelText("PIN"), { target: { value: "123456" } });
    await click("Geri yükle");
    expect(screen.getByText(/tahmin edilmesi kolay/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("PIN"), { target: { value: "482915" } });
    fireEvent.change(screen.getByLabelText("PIN (tekrar)"), { target: { value: "482916" } });
    await click("Geri yükle");
    expect(screen.getByText("İki PIN aynı değil.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("PIN (tekrar)"), { target: { value: "482915" } });
    await click("Geri yükle");
    await screen.findByRole("heading", { name: "Bilet anahtarınız" }, SLOW);
    expect(document.querySelector(".wallet__key").textContent).toBe(VECTOR_KEY);
    expect(screen.queryByText("Kurtarma kelimelerinizi yedekleyin.")).toBeNull();
  });

  it("goes back to the create screen", async () => {
    render(<App walletOptions={options()} api={api} />);
    await screen.findByRole("heading", { name: "Cüzdan oluştur" });
    await click("Kelimelerle geri yükle");
    await click("Vazgeç");
    expect(screen.getByRole("heading", { name: "Cüzdan oluştur" })).toBeTruthy();
  });
});
