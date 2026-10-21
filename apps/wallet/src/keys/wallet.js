// Wallet lifecycle on top of keys.js and storage.js.
import { DEFAULT_HOLDER_PATH, NETWORK, createMnemonic, deriveHolderPublicKey, normalizeMnemonic } from "./keys.js";

/** Public view of a stored wallet: never includes the recovery phrase. */
export function publicWallet(record) {
  return record
    ? {
        network: record.network,
        path: record.path,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        encrypted: record.encrypted,
      }
    : null;
}

/**
 * Create and persist a wallet. `mnemonic` is for restore and tests; without it a
 * fresh phrase is generated. Rejects if a wallet already exists.
 */
export async function createWallet(store, { mnemonic, now = () => new Date() } = {}) {
  const phrase = mnemonic === undefined ? createMnemonic() : normalizeMnemonic(mnemonic);
  const publicKey = await deriveHolderPublicKey(phrase);
  const record = await store.create({
    network: NETWORK,
    path: DEFAULT_HOLDER_PATH,
    publicKey,
    mnemonic: phrase,
    encrypted: false,
    createdAt: now().toISOString(),
  });
  return publicWallet(record);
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
