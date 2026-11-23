// PIN encryption of the recovery phrase (WALLET-03).
//
// The phrase is sealed with AES-256-GCM under a key stretched from the PIN with
// PBKDF2-SHA256 (WebCrypto). Salt and IV are random per seal; the holder's public
// key is the GCM additional data, so a sealed phrase cannot be moved to another
// wallet record unnoticed. A wrong PIN and a tampered record look the same to
// GCM: both are WrongPinError. Iterations are stored with the record, so the
// cost can be raised later without breaking old wallets.

export const PBKDF2_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 1_000;
export const PIN_MIN = 6;
export const PIN_MAX = 12;
const SALT_BYTES = 16;
const IV_BYTES = 12;

/** Too many wrong PINs: wait before the next try. */
export const FREE_ATTEMPTS = 5;
const MAX_DELAY_MS = 60 * 60 * 1000;

export class WrongPinError extends Error {
  constructor() {
    super("wrong PIN or damaged wallet record");
    this.name = "WrongPinError";
  }
}

const WEAK = new Set(["0123456789", "1234567890", "9876543210", "0987654321"]);

/** null when `pin` is acceptable, else "format" (6–12 digits) or "weak". */
export function pinProblem(pin) {
  if (typeof pin !== "string" || !new RegExp(`^\\d{${PIN_MIN},${PIN_MAX}}$`).test(pin)) return "format";
  if (/^(\d)\1+$/.test(pin)) return "weak"; // 000000, 111111 …
  const runs = [...WEAK].some((run) => run.includes(pin)); // 123456, 654321 …
  return runs ? "weak" : null;
}

export const PIN_TEXT = Object.freeze({
  format: `PIN ${PIN_MIN}–${PIN_MAX} rakamdan oluşmalı.`,
  weak: "Bu PIN tahmin edilmesi kolay (aynı ya da sıralı rakamlar). Başka bir PIN seçin.",
  mismatch: "İki PIN aynı değil.",
  wrong: "PIN yanlış.",
});

/** How long to wait after `failed` wrong PINs: nothing for the first few, then doubling. */
export function pinDelayMs(failed) {
  if (failed < FREE_ATTEMPTS) return 0;
  return Math.min(30_000 * 2 ** (failed - FREE_ATTEMPTS), MAX_DELAY_MS);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function pinKey(pin, salt, iterations, subtle) {
  const base = await subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Structural check of a sealed phrase as stored (no secrets needed). */
export function isSealed(sealed) {
  return Boolean(
    sealed &&
      sealed.alg === "AES-256-GCM" &&
      sealed.kdf === "PBKDF2-SHA256" &&
      Number.isSafeInteger(sealed.iterations) &&
      sealed.iterations >= MIN_ITERATIONS &&
      [sealed.salt, sealed.iv, sealed.data].every((v) => typeof v === "string" && v.length > 0),
  );
}

/**
 * Seal `phrase` with `pin`, bound to `publicKey`. Options are for tests: fewer
 * iterations, a fixed random source, another SubtleCrypto.
 */
export async function sealPhrase(
  phrase,
  pin,
  publicKey,
  {
    iterations = PBKDF2_ITERATIONS,
    subtle = globalThis.crypto.subtle,
    random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  } = {},
) {
  if (pinProblem(pin)) throw new Error(`PIN rejected: ${pinProblem(pin)}`);
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS) throw new Error("too few iterations");
  const salt = random(SALT_BYTES);
  const iv = random(IV_BYTES);
  const key = await pinKey(pin, salt, iterations, subtle);
  const data = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(publicKey) },
    key,
    encoder.encode(phrase),
  );
  return {
    alg: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
  };
}

/** The phrase in `sealed`; WrongPinError for a wrong PIN or a changed record. */
export async function openPhrase(sealed, pin, publicKey, { subtle = globalThis.crypto.subtle } = {}) {
  if (!isSealed(sealed)) throw new WrongPinError();
  const key = await pinKey(String(pin), fromBase64(sealed.salt), sealed.iterations, subtle);
  try {
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encoder.encode(publicKey) },
      key,
      fromBase64(sealed.data),
    );
    return decoder.decode(plain);
  } catch {
    throw new WrongPinError();
  }
}
