// WALLET-01: IndexedDB persistence (fake-indexeddb) and the wallet lifecycle.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  DB_NAME,
  RECORD_ID,
  STORE,
  WalletStorageError,
  openWalletStore,
} from "../../apps/wallet/src/keys/storage.js";
import {
  createWallet,
  loadWallet,
  publicWallet,
  requestPersistentStorage,
} from "../../apps/wallet/src/keys/wallet.js";

const VECTOR = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const VECTOR_KEY = "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319";
const NOW = () => new Date("2027-05-01T10:00:00Z");

async function rawPut(indexedDB, record) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

describe("openWalletStore", () => {
  it("starts empty, stores a wallet and keeps it across reopen", async () => {
    const indexedDB = new IDBFactory();
    const store = await openWalletStore({ indexedDB });
    expect(await store.load()).toBeNull();
    const created = await createWallet(store, { mnemonic: VECTOR, now: NOW });
    store.close();

    const reopened = await openWalletStore({ indexedDB });
    const record = await reopened.load();
    expect(record).toMatchObject({
      id: RECORD_ID,
      version: 1,
      network: "signet",
      path: "m/84'/1'/0'/0/0",
      publicKey: VECTOR_KEY,
      mnemonic: VECTOR,
      encrypted: false,
      createdAt: "2027-05-01T10:00:00.000Z",
    });
    expect(await loadWallet(reopened)).toEqual(created);
    reopened.close();
  });

  it("refuses to overwrite an existing wallet", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await createWallet(store, { mnemonic: VECTOR, now: NOW });
    const error = await createWallet(store, { now: NOW }).catch((e) => e);
    expect(error).toBeInstanceOf(WalletStorageError);
    expect(error.cause.name).toBe("ConstraintError");
    expect((await store.load()).mnemonic).toBe(VECTOR);
  });

  it("clears the wallet", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await createWallet(store, { mnemonic: VECTOR, now: NOW });
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("rejects malformed stored records", async () => {
    const indexedDB = new IDBFactory();
    (await openWalletStore({ indexedDB })).close();
    await rawPut(indexedDB, { id: RECORD_ID, version: 1, mnemonic: VECTOR, path: "m/0", publicKey: "xx" });
    const store = await openWalletStore({ indexedDB });
    await expect(store.load()).rejects.toThrow(/malformed/);
  });

  it("rejects malformed records before writing", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await expect(store.create({ mnemonic: VECTOR, path: "m/0", publicKey: "nope" })).rejects.toThrow(
      WalletStorageError,
    );
    expect(await store.load()).toBeNull();
  });

  it("reports a missing or failing IndexedDB", async () => {
    await expect(openWalletStore({ indexedDB: null })).rejects.toThrow(/not available/);
    const failing = {
      open() {
        const request = { error: new Error("denied") };
        queueMicrotask(() => request.onerror());
        return request;
      },
    };
    const error = await openWalletStore({ indexedDB: failing }).catch((e) => e);
    expect(error).toBeInstanceOf(WalletStorageError);
    expect(error.cause.message).toBe("denied");
  });
});

describe("wallet", () => {
  it("normalizes a given phrase before storing it", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    const wallet = await createWallet(store, { mnemonic: ` ${VECTOR.toUpperCase()} `, now: NOW });
    expect(wallet.publicKey).toBe(VECTOR_KEY);
    expect((await store.load()).mnemonic).toBe(VECTOR);
  });

  it("generates a fresh phrase when none is given", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    const wallet = await createWallet(store, { now: NOW });
    expect(wallet.publicKey).toMatch(/^0[23][0-9a-f]{64}$/);
    expect((await store.load()).mnemonic.split(" ")).toHaveLength(12);
  });

  it("never exposes the phrase in the public view", () => {
    const view = publicWallet({ mnemonic: VECTOR, publicKey: VECTOR_KEY, network: "signet" });
    expect(JSON.stringify(view)).not.toContain("abandon");
    expect(publicWallet(null)).toBeNull();
  });

  it("asks for persistent storage only when not already granted", async () => {
    const persist = vi.fn().mockResolvedValue(true);
    expect(await requestPersistentStorage({ persisted: async () => false, persist })).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
    expect(await requestPersistentStorage({ persisted: async () => true, persist })).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
    expect(await requestPersistentStorage(undefined)).toBeNull();
    expect(await requestPersistentStorage({ persist: () => Promise.reject(new Error("x")) })).toBeNull();
  });
});
