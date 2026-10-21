// Holder keys: BIP39 recovery phrase -> BIP32 -> compressed secp256k1 key.
// Signet only (coin type 1). See apps/wallet/README.md for the storage warning.
import { HDKey } from "@scure/bip32";
import { generateMnemonic, mnemonicToSeed, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export const NETWORK = "signet";
/** SLIP-44 coin type shared by every Bitcoin test network, signet included. */
export const COIN_TYPE = 1;
export const MNEMONIC_STRENGTH_BITS = 128; // 12 words
export const MNEMONIC_WORD_COUNTS = Object.freeze([12, 15, 18, 21, 24]);

/** BIP84-style path for the holder key: m/84'/1'/account'/0/index. */
export function holderPath(index = 0, account = 0) {
  for (const [name, value] of [["index", index], ["account", account]]) {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** 31) {
      throw new RangeError(`${name} must be an integer in [0, 2^31)`);
    }
  }
  return `m/84'/${COIN_TYPE}'/${account}'/0/${index}`;
}

export const DEFAULT_HOLDER_PATH = holderPath(0);

export function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Canonical form: NFKD, lower case, single spaces (how BIP39 words are compared). */
export function normalizeMnemonic(text) {
  if (typeof text !== "string") return "";
  return text.normalize("NFKD").toLowerCase().trim().split(/\s+/u).filter(Boolean).join(" ");
}

/** A fresh 12-word English phrase from crypto.getRandomValues. */
export function createMnemonic() {
  return generateMnemonic(wordlist, MNEMONIC_STRENGTH_BITS);
}

/** True for a known-length English phrase with a valid checksum. */
export function isValidMnemonic(text) {
  const mnemonic = normalizeMnemonic(text);
  if (!MNEMONIC_WORD_COUNTS.includes(mnemonic.split(" ").length)) return false;
  return validateMnemonic(mnemonic, wordlist);
}

/**
 * Derive the holder key. Returns the 33-byte compressed public key as hex and the
 * 32-byte private key as bytes; callers should not keep the private key around.
 */
export async function deriveHolderKey(mnemonic, { path = DEFAULT_HOLDER_PATH, passphrase = "" } = {}) {
  const normalized = normalizeMnemonic(mnemonic);
  if (!isValidMnemonic(normalized)) throw new Error("invalid recovery phrase");
  const seed = await mnemonicToSeed(normalized, passphrase);
  try {
    const node = HDKey.fromMasterSeed(seed).derive(path);
    const privateKey = Uint8Array.from(node.privateKey);
    const publicKey = toHex(node.publicKey);
    node.wipePrivateData();
    return { path, publicKey, privateKey };
  } finally {
    seed.fill(0);
  }
}

/** Public key only; wipes the private key before returning. */
export async function deriveHolderPublicKey(mnemonic, options) {
  const { publicKey, privateKey } = await deriveHolderKey(mnemonic, options);
  privateKey.fill(0);
  return publicKey;
}
