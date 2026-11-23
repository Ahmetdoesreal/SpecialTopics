// Wallet lifecycle on top of keys.js and storage.js.
//
// WALLET-03: a wallet made here is sealed with the holder's PIN (pin.js). A
// sealed wallet is opened with `unlockWallet`, which returns the phrase for the
// session; it is never written back in plain text. `createWallet` without a PIN
// still writes a version 1 (plain) record: that is what wallets from before
// WALLET-03 look like, and `protectWallet` moves them to a sealed one.
import { checkRestorePhrase } from "./backup.js";
import { DEFAULT_HOLDER_PATH, NETWORK, createMnemonic, deriveHolderPublicKey, normalizeMnemonic } from "./keys.js";
import { WrongPinError, openPhrase, pinDelayMs, pinProblem, sealPhrase } from "./pin.js";
import { RECORD_VERSION } from "./storage.js";

/** The PIN is not acceptable for a new seal (`problem`: "format" or "weak"). */
export class PinRuleError extends Error {
  constructor(problem) {
    super(`PIN rejected: ${problem}`);
    this.name = "PinRuleError";
    this.problem = problem;
  }
}

/** Too many wrong PINs: no new try before `until` (ms since epoch). */
export class PinWaitError extends Error {
  constructor(until) {
    super("too many wrong PINs, wait");
    this.name = "PinWaitError";
    this.until = until;
  }
}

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
        encrypted: record.version === RECORD_VERSION,
        backedUpAt: record.backedUpAt ?? null,
      }
    : null;
}

/**
 * Create and persist a wallet. `mnemonic` is for restore and tests; without it a
 * fresh phrase is generated. With `pin` the phrase is sealed (WALLET-03); without
 * one the record is a legacy plain one. `pinOptions` go to sealPhrase (tests use
 * fewer iterations). Rejects if a wallet already exists.
 */
export async function createWallet(
  store,
  { mnemonic, pin, pinOptions, now = () => new Date(), backedUp = false } = {},
) {
  if (pin !== undefined && pinProblem(pin)) throw new PinRuleError(pinProblem(pin));
  const phrase = mnemonic === undefined ? createMnemonic() : normalizeMnemonic(mnemonic);
  const publicKey = await deriveHolderPublicKey(phrase);
  const createdAt = now().toISOString();
  const secret =
    pin === undefined
      ? { mnemonic: phrase, encrypted: false }
      : { sealed: await sealPhrase(phrase, pin, publicKey, pinOptions), encrypted: true };
  const record = await store.create({
    network: NETWORK,
    path: DEFAULT_HOLDER_PATH,
    publicKey,
    ...secret,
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
export async function restoreWallet(store, text, { now, pin, pinOptions } = {}) {
  const result = checkRestorePhrase(text);
  if (!result.ok) throw new RestoreError(result);
  return createWallet(store, { mnemonic: result.phrase, now, pin, pinOptions, backedUp: true });
}

/**
 * Open a sealed wallet with `pin`; returns the recovery phrase for this session.
 * After FREE_ATTEMPTS wrong PINs each try waits longer (PinWaitError until then);
 * the count is kept with the record, so reloading the page does not reset it.
 * A legacy (plain) wallet needs no PIN and returns its phrase.
 */
export async function unlockWallet(store, pin, { now = () => new Date() } = {}) {
  const record = await store.load();
  if (!record) throw new Error("no wallet");
  if (record.version !== RECORD_VERSION) return record.mnemonic;
  const at = now().getTime();
  if (record.pinLockedUntil && at < Date.parse(record.pinLockedUntil)) {
    throw new PinWaitError(Date.parse(record.pinLockedUntil));
  }
  try {
    const phrase = await openPhrase(record.sealed, pin, record.publicKey);
    if ((await deriveHolderPublicKey(phrase, { path: record.path })) !== record.publicKey) {
      throw new WrongPinError();
    }
    if (record.failedPins) await store.update({ failedPins: 0, pinLockedUntil: null });
    return phrase;
  } catch (error) {
    if (!(error instanceof WrongPinError)) throw error;
    const failedPins = (record.failedPins ?? 0) + 1;
    const delay = pinDelayMs(failedPins);
    await store.update({
      failedPins,
      pinLockedUntil: delay ? new Date(at + delay).toISOString() : null,
    });
    error.failedPins = failedPins;
    error.waitUntil = delay ? at + delay : null;
    throw error;
  }
}

/**
 * Seal a legacy wallet's plain phrase with `pin` (WALLET-03 migration). The seal
 * is opened and checked against the stored public key before the plain record is
 * replaced, so a failed write never leaves the holder without a usable phrase.
 */
export async function protectWallet(store, pin, { pinOptions } = {}) {
  if (pinProblem(pin)) throw new PinRuleError(pinProblem(pin));
  const record = await store.load();
  if (!record) throw new Error("no wallet");
  if (record.version === RECORD_VERSION) return publicWallet(record);
  const sealed = await sealPhrase(record.mnemonic, pin, record.publicKey, pinOptions);
  const check = await openPhrase(sealed, pin, record.publicKey);
  if ((await deriveHolderPublicKey(check, { path: record.path })) !== record.publicKey) {
    throw new Error("sealed phrase does not give the stored key");
  }
  return publicWallet(await store.protect(sealed));
}

/**
 * The store as signers see it (gateMessage, transferPsbt, souvenirTx read
 * `record.mnemonic`): the stored record with the session's phrase filled in.
 */
export function unlockedStore(store, phrase) {
  return {
    async load() {
      const record = await store.load();
      return record && { ...record, mnemonic: phrase };
    },
  };
}

/** The stored recovery phrase of a legacy wallet, for the backup screen only. */
export async function readRecoveryPhrase(store) {
  const record = await store.load();
  if (!record) throw new Error("no wallet");
  if (record.version === RECORD_VERSION) throw new Error("wallet is locked");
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
