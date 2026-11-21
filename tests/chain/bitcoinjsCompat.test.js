// CHAIN-09: the wallet's bitcoinjs-lib side of the PSBT contract with services/chain.
// The Python suite (test_bip174_unit.py, test_bitcoinjs_unit.py) checks the other side
// against the same fixtures.
import { Psbt } from "bitcoinjs-lib";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PsbtCheckError,
  checkTransferPsbt,
  holderSignatureValid,
  signTransferPsbt,
  unsignedTxid,
} from "../../apps/wallet/src/transfers/transferPsbt.js";

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");
const read = (name) => JSON.parse(readFileSync(resolve(fixtures, name), "utf8"));
const VECTORS = read("bip174_vectors.json").vectors;
const DATA = read("bitcoinjs_transfer.json");
const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// bitcoinjs writes a transaction without inputs in the segwit layout, so these two
// valid vectors parse but do not re-serialize byte for byte (the Python codec does).
const NO_ROUND_TRIP = new Set([
  "PSBT with global unsigned tx that has 0 inputs and 0 outputs",
  "PSBT with 0 inputs",
]);

describe("BIP174 vectors agree with the Python codec", () => {
  for (const vector of VECTORS.filter((v) => v.group === "invalid")) {
    it(`rejects: ${vector.description}`, () => {
      expect(() => Psbt.fromBase64(vector.base64)).toThrow();
    });
  }
  for (const vector of VECTORS.filter((v) => v.group === "valid")) {
    it(`accepts: ${vector.description}`, () => {
      const psbt = Psbt.fromBase64(vector.base64);
      if (!NO_ROUND_TRIP.has(vector.description)) expect(psbt.toBase64()).toBe(vector.base64);
    });
  }
});

describe("the Python-built transfer PSBT", () => {
  const request = { to_pubkey: DATA.buyer_pubkey, txid: DATA.txid };
  const ticket = { outpoint: DATA.ticket_outpoint, lock_height: DATA.lock_height };

  it("parses, round-trips and has the txid Python computed", () => {
    const psbt = Psbt.fromBase64(DATA.unsigned_psbt);
    expect(psbt.toBase64()).toBe(DATA.unsigned_psbt);
    expect(unsignedTxid(psbt)).toBe(DATA.txid);
  });

  it("passes the wallet's checks", () => {
    const checked = checkTransferPsbt(DATA.unsigned_psbt, {
      request,
      ticket,
      holderPubkey: DATA.holder_pubkey,
    });
    expect(checked.index).toBe(0);
    expect(checked.current).toEqual({
      holder: DATA.holder_pubkey,
      club: DATA.club_pubkey,
      lockHeight: DATA.lock_height,
    });
  });

  it("signs the BIP143 digest Python computed, reproducing the fixture exactly", () => {
    const signed = signTransferPsbt(DATA.unsigned_psbt, {
      request,
      ticket,
      privateKey: hexToBytes(DATA.holder_private_key),
    });
    expect(signed).toBe(DATA.signed_psbt);
    let digest = null;
    Psbt.fromBase64(signed).validateSignaturesOfInput(0, (pubkey, msghash) => {
      digest = toHex(msghash);
      return true;
    });
    expect(digest).toBe(DATA.sighash);
    expect(holderSignatureValid(signed, DATA.ticket_outpoint, DATA.holder_pubkey)).toBe(true);
  });

  it("refuses to sign when the buyer or the txid differ", () => {
    const privateKey = hexToBytes(DATA.holder_private_key);
    const codeOf = (req) => {
      try {
        signTransferPsbt(DATA.unsigned_psbt, { request: req, ticket, privateKey });
      } catch (error) {
        expect(error).toBeInstanceOf(PsbtCheckError);
        return error.code;
      }
      return null;
    };
    expect(codeOf({ ...request, to_pubkey: DATA.club_pubkey })).toBe("wrong_new_holder");
    expect(codeOf({ ...request, txid: "00".repeat(32) })).toBe("wrong_txid");
  });
});
