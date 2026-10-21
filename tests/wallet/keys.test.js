// WALLET-01: BIP39 phrase -> BIP32 holder key (signet), checked against published vectors.
import { secp256k1 } from "@noble/curves/secp256k1";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COIN_TYPE,
  DEFAULT_HOLDER_PATH,
  createMnemonic,
  deriveHolderKey,
  deriveHolderPublicKey,
  holderPath,
  isValidMnemonic,
  normalizeMnemonic,
  toHex,
} from "../../apps/wallet/src/keys/keys.js";

// BIP84 test vector phrase. TEST ONLY: public, never fund it.
const VECTOR = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

afterEach(() => vi.restoreAllMocks());

describe("holderPath", () => {
  it("uses the BIP84 layout with the test-network coin type", () => {
    expect(COIN_TYPE).toBe(1);
    expect(DEFAULT_HOLDER_PATH).toBe("m/84'/1'/0'/0/0");
    expect(holderPath(7, 2)).toBe("m/84'/1'/2'/0/7");
  });

  it.each([-1, 1.5, 2 ** 31, "0", NaN])("rejects index %s", (index) => {
    expect(() => holderPath(index)).toThrow(RangeError);
  });
});

describe("deriveHolderKey", () => {
  it("matches the BIP84 mainnet vector m/84'/0'/0'/0/0", async () => {
    expect(await deriveHolderPublicKey(VECTOR, { path: "m/84'/0'/0'/0/0" })).toBe(
      "0330d54fd0dd420a6e5f8d3624f5f3482cae350f79d5f0753bf5beef9c2d91af3c",
    );
  });

  it("matches the BIP84 testnet vector at the default signet path", async () => {
    // P2WPKH of this key is tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl, the published
    // BIP84 testnet address (checked with services/chain bech32).
    expect(await deriveHolderPublicKey(VECTOR)).toBe(
      "02e7ab2537b5d49e970309aae06e9e49f36ce1c9febbd44ec8e0d1cca0b4f9c319",
    );
  });

  it("returns a 32-byte private key whose public key an independent library agrees on", async () => {
    const { path, publicKey, privateKey } = await deriveHolderKey(VECTOR);
    expect(path).toBe(DEFAULT_HOLDER_PATH);
    expect(privateKey).toBeInstanceOf(Uint8Array);
    expect(privateKey).toHaveLength(32);
    expect(toHex(secp256k1.getPublicKey(privateKey, true))).toBe(publicKey);
    expect(publicKey).toMatch(/^0[23][0-9a-f]{64}$/); // contracts PubKey pattern
  });

  it("gives different keys for other indexes and passphrases", async () => {
    const base = await deriveHolderPublicKey(VECTOR);
    const other = await deriveHolderPublicKey(VECTOR, { path: holderPath(1) });
    const salted = await deriveHolderPublicKey(VECTOR, { passphrase: "TREZOR" });
    expect(new Set([base, other, salted]).size).toBe(3);
  });

  it("ignores case and extra whitespace in the phrase", async () => {
    const messy = `  ${VECTOR.toUpperCase().replaceAll(" ", " \n\t ")}  `;
    expect(await deriveHolderPublicKey(messy)).toBe(await deriveHolderPublicKey(VECTOR));
  });

  it("rejects invalid phrases", async () => {
    await expect(deriveHolderKey("abandon ".repeat(12).trim())).rejects.toThrow(/invalid recovery phrase/);
  });
});

describe("mnemonics", () => {
  it("creates valid, distinct 12-word phrases from crypto.getRandomValues", () => {
    const random = vi.spyOn(globalThis.crypto, "getRandomValues");
    const a = createMnemonic();
    const b = createMnemonic();
    expect(random).toHaveBeenCalled();
    expect(a.split(" ")).toHaveLength(12);
    expect(isValidMnemonic(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it.each([
    ["checksum mismatch", "abandon ".repeat(12).trim()],
    ["unknown word", VECTOR.replace("about", "aboutt")],
    ["11 words", VECTOR.split(" ").slice(1).join(" ")],
    ["13 words", `${VECTOR} abandon`],
    ["empty", ""],
    ["not a string", 42],
  ])("rejects %s", (_name, phrase) => {
    expect(isValidMnemonic(phrase)).toBe(false);
  });

  it("accepts 24-word phrases", () => {
    const words = "zoo ".repeat(23) + "vote";
    expect(isValidMnemonic(words)).toBe(true);
  });

  it("normalizes to lower-case single-spaced NFKD", () => {
    expect(normalizeMnemonic("  Abandon　ABOUT ")).toBe("abandon about");
    expect(normalizeMnemonic(null)).toBe("");
  });
});
