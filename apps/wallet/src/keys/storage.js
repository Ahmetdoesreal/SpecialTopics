// IndexedDB persistence for the wallet record.
//
// Record version 2 (WALLET-03) keeps the recovery phrase only sealed with the
// holder's PIN (`sealed`, see pin.js). Version 1 records, written before
// WALLET-03, hold the phrase in plain text; `protect` turns one into version 2
// in a single write, so the plain phrase is gone the moment the sealed one is in.
import { isSealed } from "./pin.js";

export const DB_NAME = "campus-tickets-wallet";
export const DB_VERSION = 1;
export const STORE = "wallet";
export const RECORD_ID = "holder";
export const RECORD_VERSION = 2;
export const LEGACY_VERSION = 1;

export class WalletStorageError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "WalletStorageError";
  }
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(indexedDB, name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("database upgrade blocked by another tab"));
  });
}

function checkRecord(record) {
  const common =
    record &&
    record.id === RECORD_ID &&
    typeof record.path === "string" &&
    /^0[23][0-9a-f]{64}$/.test(record.publicKey ?? "");
  const legacy =
    record?.version === LEGACY_VERSION && typeof record.mnemonic === "string" && !("sealed" in record);
  const sealed = record?.version === RECORD_VERSION && isSealed(record.sealed) && !("mnemonic" in record);
  if (!common || !(legacy || sealed)) throw new WalletStorageError("stored wallet record is malformed");
  return record;
}

/**
 * Open the wallet store. Every method resolves or rejects with WalletStorageError.
 * Pass `indexedDB` to use another factory (tests use fake-indexeddb).
 */
export async function openWalletStore({ indexedDB = globalThis.indexedDB, name = DB_NAME } = {}) {
  if (!indexedDB) throw new WalletStorageError("IndexedDB is not available in this browser");
  let db;
  try {
    db = await openDatabase(indexedDB, name);
  } catch (error) {
    throw new WalletStorageError("could not open wallet storage", error);
  }

  async function run(mode, action) {
    try {
      const tx = db.transaction(STORE, mode);
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
      // Promise.all so a failed request does not leave the tx rejection unhandled.
      const [result] = await Promise.all([promisify(action(tx.objectStore(STORE))), done]);
      return result;
    } catch (error) {
      if (error instanceof WalletStorageError) throw error;
      throw new WalletStorageError(`wallet storage ${mode} failed`, error);
    }
  }

  return {
    /** The stored record, or null when no wallet exists yet. */
    async load() {
      const record = await run("readonly", (store) => store.get(RECORD_ID));
      return record === undefined ? null : checkRecord(record);
    },
    /**
     * Store a new record; refuses to overwrite an existing wallet. With `sealed`
     * it is a version 2 record; with a plain `mnemonic`, a version 1 (legacy) one.
     */
    async create(fields) {
      const version = "sealed" in fields ? RECORD_VERSION : LEGACY_VERSION;
      const record = checkRecord({ ...fields, id: RECORD_ID, version });
      // add() fails with ConstraintError if a wallet is already stored.
      await run("readwrite", (store) => store.add(record));
      return record;
    },
    /**
     * Change metadata of the stored wallet (e.g. backedUpAt, WALLET-02). The
     * keys themselves (mnemonic, path, publicKey) never change after create.
     */
    async update(changes) {
      for (const key of ["id", "version", "mnemonic", "sealed", "path", "publicKey", "network"]) {
        if (key in changes) throw new WalletStorageError(`${key} cannot be changed`);
      }
      const current = await this.load();
      if (!current) throw new WalletStorageError("no wallet to update");
      const record = checkRecord({ ...current, ...changes });
      await run("readwrite", (store) => store.put(record));
      return record;
    },
    /**
     * Replace a version 1 record's plain phrase by `sealed` (WALLET-03). The key
     * fields stay as they are; the plain phrase is not kept anywhere.
     */
    async protect(sealed) {
      const current = await this.load();
      if (!current) throw new WalletStorageError("no wallet to protect");
      if (current.version !== LEGACY_VERSION) throw new WalletStorageError("wallet is already protected");
      const rest = { ...current };
      delete rest.mnemonic;
      const record = checkRecord({ ...rest, version: RECORD_VERSION, sealed, encrypted: true });
      await run("readwrite", (store) => store.put(record));
      return record;
    },
    async clear() {
      await run("readwrite", (store) => store.delete(RECORD_ID));
    },
    close() {
      db.close();
    },
  };
}
