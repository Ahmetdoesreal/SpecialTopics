// Wallet lifecycle on top of keys.js and storage.js.
import { checkRestorePhrase } from "./backup.js";
import { DEFAULT_HOLDER_PATH, NETWORK, createMnemonic, deriveHolderPublicKey, normalizeMnemonic } from "./keys.js";

/** A phrase that cannot be restored; `result` is checkRestorePhrase's answer. */
export class RestoreError extends Error {
  constructor(result) {
    super(`recovery phrase rejected: ${result.reason}`);
    this.name = "RestoreError";
    this.result = result;
  }
}

/** Public view of a stored wallet: never includes the recovery phrase. */
export function publicWallet(record) {
  return record
    ? {
        network: record.network,
        path: record.path,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        encrypted: record.encrypted,
        backedUpAt: record.backedUpAt ?? null,
      }
    : null;
}

/**
 * Create and persist a wallet. `mnemonic` is for restore and tests; without it a
 * fresh phrase is generated. Rejects if a wallet already exists.
 */
export async function createWallet(store, { mnemonic, now = () => new Date(), backedUp = false } = {}) {
  const phrase = mnemonic === undefined ? createMnemonic() : normalizeMnemonic(mnemonic);
  const publicKey = await deriveHolderPublicKey(phrase);
  const createdAt = now().toISOString();
  const record = await store.create({
    network: NETWORK,
    path: DEFAULT_HOLDER_PATH,
    publicKey,
    mnemonic: phrase,
    encrypted: false,
    createdAt,
    backedUpAt: backedUp ? createdAt : null,
  });
  return publicWallet(record);
}

/**
 * Restore a wallet from typed recovery words (WALLET-02). The phrase is checked
 * word by word first (RestoreError says what is wrong); the holder already has
 * the words on paper, so the restored wallet counts as backed up.
 */
export async function restoreWallet(store, text, { now } = {}) {
  const result = checkRestorePhrase(text);
  if (!result.ok) throw new RestoreError(result);
  return createWallet(store, { mnemonic: result.phrase, now, backedUp: true });
}

/** The stored recovery phrase, for the backup screen only. */
export async function readRecoveryPhrase(store) {
  const record = await store.load();
  if (!record) throw new Error("no wallet");
  return record.mnemonic;
}

/** Record that the holder wrote the words down and passed the check. */
export async function confirmBackup(store, { now = () => new Date() } = {}) {
  return publicWallet(await store.update({ backedUpAt: now().toISOString() }));
}

export async function loadWallet(store) {
  return publicWallet(await store.load());
}

/** Ask the browser not to evict the wallet under storage pressure. */
export async function requestPersistentStorage(storage = globalThis.navigator?.storage) {
  if (!storage?.persist) return null;
  try {
    return (await storage.persisted?.()) || (await storage.persist());
  } catch {
    return null;
  }
}
