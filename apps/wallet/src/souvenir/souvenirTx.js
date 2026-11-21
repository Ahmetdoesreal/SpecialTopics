// The souvenir spend (WALLET-14): after the ticket's CLTV lock the holder alone
// can spend the ticket output (the script's ELSE branch). The wallet builds that
// transaction itself, pays the fee out of the ticket's 1,000 sat and sends the
// rest to a plain P2WPKH output of its own key, so the souvenir no longer depends
// on the club. GET /tickets/{id}/souvenir gives the outpoint, lock height, tip
// and witness script; nothing from the server is signed without being checked:
//
//   * the witness script must parse as a ticket script with *this* wallet's key
//     as holder and the ticket's lock height, and hash to the spent output;
//   * the lock must be open (tip >= lock height); nLockTime is the tip, the
//     input's nSequence is non-final, as CLTV requires (BIP65);
//   * the fee leaves at least the dust limit; the only output is ours.
//
// Witness: <holder_sig> <empty: ELSE branch> <witness_script>.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Transaction, payments, script as bscript } from "bitcoinjs-lib";
import { deriveHolderKey } from "../keys/keys.js";
import { NETWORK, TICKET_VALUE_SAT, parseTicketScript } from "../transfers/transferPsbt.js";

export const DEFAULT_FEE_RATE = 2; // sat/vB
export const DUST_LIMIT_SAT = 294; // P2WPKH
export const SEQUENCE_CLTV = 0xfffffffd; // non-final (and RBF), so nLockTime counts
const DUMMY_SIG = new Uint8Array(73).fill(1); // the longest DER signature + sighash byte

export class SouvenirError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SouvenirError";
    this.code = code;
  }
}

function parseOutpoint(outpoint) {
  const match = /^([0-9a-f]{64}):(\d+)$/.exec(outpoint ?? "");
  if (!match) throw new SouvenirError("invalid_status", "the ticket has no valid outpoint");
  return { txid: match[1], vout: Number(match[2]) };
}

/** Check GET /tickets/{id}/souvenir against this wallet; returns the witness script. */
export function checkSouvenirStatus(status, holderPubkey) {
  if (!status || status.holder_pubkey !== holderPubkey) {
    throw new SouvenirError("not_my_ticket", "the ticket is not held by this wallet's key");
  }
  if (status.released_txid) throw new SouvenirError("already_released", "the souvenir is already yours");
  if (status.value_sat !== TICKET_VALUE_SAT) {
    throw new SouvenirError("wrong_value", "the ticket output is not worth 1,000 sat");
  }
  let witnessScript;
  try {
    witnessScript = hexToBytes(status.witness_script_hex);
  } catch {
    throw new SouvenirError("wrong_script", "the witness script is not hex");
  }
  const parsed = parseTicketScript(witnessScript);
  if (!parsed || parsed.holder !== holderPubkey || parsed.lockHeight !== status.lock_height) {
    throw new SouvenirError("wrong_script", "the witness script is not this ticket's script");
  }
  if (!Number.isSafeInteger(status.tip_height) || status.tip_height < status.lock_height) {
    throw new SouvenirError("lock_not_open", "the club's lock is still on");
  }
  return witnessScript;
}

function unsignedSpend({ txid, vout, locktime, script, value }) {
  const tx = new Transaction();
  tx.version = 2;
  tx.locktime = locktime;
  tx.addInput(Uint8Array.from(hexToBytes(txid)).reverse(), vout, SEQUENCE_CLTV);
  tx.addOutput(script, BigInt(value));
  return tx;
}

/**
 * Build and sign the holder-only spend. Returns { hex, txid, feeSat, valueSat }.
 * `privateKey` is the holder key (Uint8Array); it is not kept.
 */
export function buildSouvenirTx(status, { privateKey, feeRate = DEFAULT_FEE_RATE }) {
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  const witnessScript = checkSouvenirStatus(status, bytesToHex(publicKey));
  if (!Number.isFinite(feeRate) || feeRate < 1) throw new SouvenirError("bad_fee_rate", "fee rate must be at least 1 sat/vB");
  const { txid, vout } = parseOutpoint(status.outpoint);
  const ours = payments.p2wpkh({ pubkey: publicKey, network: NETWORK }).output;
  const base = { txid, vout, locktime: status.tip_height, script: ours };

  // Size with the longest possible signature: the paid rate never falls below feeRate.
  const sizing = unsignedSpend({ ...base, value: 0 });
  sizing.setWitness(0, [DUMMY_SIG, new Uint8Array(0), witnessScript]);
  const feeSat = Math.ceil(sizing.virtualSize() * feeRate);
  const valueSat = TICKET_VALUE_SAT - feeSat;
  if (valueSat < DUST_LIMIT_SAT) {
    throw new SouvenirError("fee_too_high", `at ${feeRate} sat/vB the fee leaves less than the dust limit`);
  }

  const tx = unsignedSpend({ ...base, value: valueSat });
  const hash = tx.hashForWitnessV0(0, witnessScript, BigInt(TICKET_VALUE_SAT), Transaction.SIGHASH_ALL);
  const compact = secp256k1.sign(hash, privateKey, { prehash: false, lowS: true });
  if (!secp256k1.verify(compact, hash, publicKey, { prehash: false })) {
    throw new SouvenirError("signing_failed", "the signature did not verify");
  }
  const signature = bscript.signature.encode(compact, Transaction.SIGHASH_ALL);
  tx.setWitness(0, [signature, new Uint8Array(0), witnessScript]);
  return { hex: tx.toHex(), txid: tx.getId(), feeSat, valueSat };
}

/** Load the stored holder key, build and sign the souvenir spend, and wipe the key. */
export async function signSouvenirWithWallet(store, status, options = {}) {
  const record = await store.load();
  if (!record) throw new Error("no wallet on this device");
  const { privateKey, publicKey } = await deriveHolderKey(record.mnemonic, { path: record.path });
  try {
    if (publicKey !== record.publicKey) throw new Error("stored wallet key does not match its phrase");
    return buildSouvenirTx(status, { ...options, privateKey });
  } finally {
    privateKey.fill(0);
  }
}

/**
 * Mock/test helper, the checks services/api makes (tickets/souvenir.py): the
 * transaction spends only `outpoint` on the holder-only path with a valid
 * SIGHASH_ALL signature and an nLockTime between lock height and tip. Returns an
 * error code or null.
 */
export function souvenirSpendProblem(hex, { outpoint, witnessScriptHex, lockHeight, tipHeight, holderPubkey }) {
  let tx;
  try {
    tx = Transaction.fromHex(hex);
  } catch {
    return "invalid_tx";
  }
  const { txid, vout } = parseOutpoint(outpoint);
  if (tx.ins.length !== 1 || bytesToHex(Uint8Array.from(tx.ins[0].hash).reverse()) !== txid || tx.ins[0].index !== vout) {
    return "not_this_ticket";
  }
  const witness = tx.ins[0].witness ?? [];
  if (witness.length !== 3 || witness[1].length !== 0 || bytesToHex(witness[2]) !== witnessScriptHex) {
    return "not_holder_only";
  }
  if (tx.ins[0].sequence === 0xffffffff || tx.locktime < lockHeight || tx.locktime > tipHeight) return "bad_locktime";
  const total = tx.outs.reduce((sum, out) => sum + Number(out.value), 0);
  if (tx.outs.length === 0 || total > TICKET_VALUE_SAT) return "no_output";
  try {
    const { signature, hashType } = bscript.signature.decode(witness[0]);
    if (hashType !== Transaction.SIGHASH_ALL) return "bad_signature";
    const hash = tx.hashForWitnessV0(0, witness[2], BigInt(TICKET_VALUE_SAT), Transaction.SIGHASH_ALL);
    return secp256k1.verify(signature, hash, hexToBytes(holderPubkey), { prehash: false }) ? null : "bad_signature";
  } catch {
    return "bad_signature";
  }
}

export const BLOCK_MINUTES = 10;

/** "yaklaşık 3 saat" / "yaklaşık 2 gün" for a number of blocks (10 minutes each). */
export function blocksToText(blocks) {
  const minutes = blocks * BLOCK_MINUTES;
  if (minutes < 60) return `yaklaşık ${Math.max(minutes, BLOCK_MINUTES)} dakika`;
  if (minutes < 48 * 60) return `yaklaşık ${Math.round(minutes / 60)} saat`;
  return `yaklaşık ${Math.round(minutes / 1440)} gün`;
}
