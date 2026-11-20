// The holder's side of a ticket transfer (WALLET-11): read the transfer PSBT the
// club built (CHAIN-07, returned by POST /tickets/{id}/transfers), check it is
// exactly the agreed move, sign the ticket input with the holder key and hand
// the PSBT back (POST /transfers/{id}/psbt). The club co-signs and broadcasts.
//
// The wallet never signs blindly: SIGHASH_ALL commits to every input and output,
// so before signing it checks that
//   * the ticket input spends this ticket's current outpoint, from the ticket
//     script P2WSH(holder + club, CLTV) with *this wallet's* key as holder;
//   * output 0 is the same script with only the holder replaced by the buyer's
//     key (same club key, same lock height), worth the same ticket value;
//   * the unsigned transaction is the one the request names (txid).
// Fee inputs and change belong to the club wallet and are not the holder's concern.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Psbt, Transaction, networks, opcodes, script as bscript } from "bitcoinjs-lib";
import { deriveHolderKey } from "../keys/keys.js";

export const TICKET_VALUE_SAT = 1000;
export const NETWORK = networks.testnet; // signet shares testnet's parameters

const OPS = opcodes;

export class PsbtCheckError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PsbtCheckError";
    this.code = code;
  }
}

/** Witness script of a ticket held by `holder` (hex keys), CLTV at `lockHeight`. */
export function ticketWitnessScript(holder, club, lockHeight) {
  return bscript.compile([
    OPS.OP_IF,
    hexToBytes(holder),
    OPS.OP_CHECKSIGVERIFY,
    hexToBytes(club),
    OPS.OP_CHECKSIG,
    OPS.OP_ELSE,
    bscript.number.encode(lockHeight),
    OPS.OP_CHECKLOCKTIMEVERIFY,
    OPS.OP_DROP,
    hexToBytes(holder),
    OPS.OP_CHECKSIG,
    OPS.OP_ENDIF,
  ]);
}

/** P2WSH scriptPubKey: OP_0 <sha256(witness script)>. */
export function p2wshScript(witnessScript) {
  return Uint8Array.from([0x00, 0x20, ...sha256(witnessScript)]);
}

/** { holder, club, lockHeight } of a ticket witness script, or null. */
export function parseTicketScript(witnessScript) {
  const chunks = bscript.decompile(witnessScript);
  if (!chunks || chunks.length !== 12) return null;
  const want = [OPS.OP_IF, null, OPS.OP_CHECKSIGVERIFY, null, OPS.OP_CHECKSIG, OPS.OP_ELSE,
    null, OPS.OP_CHECKLOCKTIMEVERIFY, OPS.OP_DROP, null, OPS.OP_CHECKSIG, OPS.OP_ENDIF];
  for (let i = 0; i < want.length; i += 1) {
    if (want[i] !== null && chunks[i] !== want[i]) return null;
  }
  const [holder, club, lock, holderAgain] = [chunks[1], chunks[3], chunks[6], chunks[9]];
  const isKey = (k) => k instanceof Uint8Array && k.length === 33 && (k[0] === 2 || k[0] === 3);
  if (!isKey(holder) || !isKey(club) || !(lock instanceof Uint8Array)) return null;
  if (!(holderAgain instanceof Uint8Array) || bytesToHex(holderAgain) !== bytesToHex(holder)) {
    return null;
  }
  let lockHeight;
  try {
    lockHeight = bscript.number.decode(lock, 5);
  } catch {
    return null;
  }
  if (lockHeight < 1) return null;
  // Rebuilding must give the same bytes (minimal pushes only).
  const rebuilt = ticketWitnessScript(bytesToHex(holder), bytesToHex(club), lockHeight);
  if (bytesToHex(rebuilt) !== bytesToHex(witnessScript)) return null;
  return { holder: bytesToHex(holder), club: bytesToHex(club), lockHeight };
}

function parseOutpoint(outpoint) {
  const match = /^([0-9a-f]{64}):(\d+)$/.exec(outpoint ?? "");
  if (!match) throw new PsbtCheckError("invalid_ticket", "the ticket has no valid outpoint");
  return { txid: match[1], vout: Number(match[2]) };
}

const txidOf = (hash) => bytesToHex(Uint8Array.from(hash).reverse());

function parsePsbt(base64) {
  try {
    return Psbt.fromBase64(base64, { network: NETWORK });
  } catch {
    throw new PsbtCheckError("invalid_psbt", "the PSBT could not be read");
  }
}

function unsignedTxid(psbt) {
  return Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer()).getId();
}

/**
 * Check the transfer PSBT against the request and the ticket.
 * Returns { psbt, index, current, next } or throws PsbtCheckError (code:
 * invalid_psbt, ticket_input_missing, not_my_ticket, wrong_new_holder,
 * wrong_ticket_value, wrong_txid, already_signed).
 */
export function checkTransferPsbt(base64, { request, ticket, holderPubkey }) {
  const psbt = parsePsbt(base64);
  const { txid, vout } = parseOutpoint(ticket.outpoint);
  const index = psbt.txInputs.findIndex((input) => txidOf(input.hash) === txid && input.index === vout);
  if (index < 0) {
    throw new PsbtCheckError("ticket_input_missing", "the PSBT does not spend this ticket");
  }
  if (psbt.txInputs.filter((input) => txidOf(input.hash) === txid && input.index === vout).length !== 1) {
    throw new PsbtCheckError("invalid_psbt", "the ticket is spent twice");
  }
  const input = psbt.data.inputs[index];
  const witnessScript = input.witnessScript;
  const utxo = input.witnessUtxo;
  const current = witnessScript ? parseTicketScript(witnessScript) : null;
  if (!current || !utxo || bytesToHex(utxo.script) !== bytesToHex(p2wshScript(witnessScript))) {
    throw new PsbtCheckError("not_my_ticket", "the ticket input is not a ticket script");
  }
  if (current.holder !== holderPubkey) {
    throw new PsbtCheckError("not_my_ticket", "the ticket input is not held by this wallet");
  }
  if (ticket.lock_height != null && current.lockHeight !== ticket.lock_height) {
    throw new PsbtCheckError("not_my_ticket", "the ticket input has another lock height");
  }
  if (Number(utxo.value) !== TICKET_VALUE_SAT) {
    throw new PsbtCheckError("wrong_ticket_value", "the ticket input has an unexpected value");
  }
  if (input.partialSig?.length || input.finalScriptWitness) {
    throw new PsbtCheckError("already_signed", "the ticket input is already signed");
  }
  const next = ticketWitnessScript(request.to_pubkey, current.club, current.lockHeight);
  const out = psbt.txOutputs[0];
  if (!out || bytesToHex(out.script) !== bytesToHex(p2wshScript(next))) {
    throw new PsbtCheckError("wrong_new_holder", "output 0 does not go to the buyer's key");
  }
  if (Number(out.value) !== TICKET_VALUE_SAT) {
    throw new PsbtCheckError("wrong_ticket_value", "the new ticket output has an unexpected value");
  }
  const sameScript = psbt.txOutputs.filter((o) => bytesToHex(o.script) === bytesToHex(out.script));
  if (sameScript.length !== 1) {
    throw new PsbtCheckError("invalid_psbt", "the ticket output appears twice");
  }
  if (request.txid && unsignedTxid(psbt) !== request.txid) {
    throw new PsbtCheckError("wrong_txid", "the PSBT is not the transaction the request names");
  }
  return { psbt, index, current, next };
}

/** Sign the ticket input (BIP143, SIGHASH_ALL, low-S) and return the PSBT as base64. */
export function signTransferPsbt(base64, { request, ticket, privateKey }) {
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  const { psbt, index } = checkTransferPsbt(base64, {
    request,
    ticket,
    holderPubkey: bytesToHex(publicKey),
  });
  const signer = {
    publicKey,
    sign: (hash) => secp256k1.sign(hash, privateKey, { prehash: false, lowS: true }),
  };
  psbt.signInput(index, signer, [Transaction.SIGHASH_ALL]);
  const valid = psbt.validateSignaturesOfInput(index, (pubkey, msghash, signature) =>
    secp256k1.verify(signature, msghash, pubkey, { prehash: false }),
  );
  if (!valid) throw new PsbtCheckError("signing_failed", "the signature did not verify");
  return psbt.toBase64();
}

/** Load the stored holder key, sign, and wipe the key again. */
export async function signTransferWithWallet(store, request, ticket) {
  const record = await store.load();
  if (!record) throw new Error("no wallet on this device");
  const { privateKey, publicKey } = await deriveHolderKey(record.mnemonic, { path: record.path });
  try {
    if (publicKey !== record.publicKey) throw new Error("stored wallet key does not match its phrase");
    return signTransferPsbt(request.psbt, { request, ticket, privateKey });
  } finally {
    privateKey.fill(0);
  }
}

/**
 * A transfer PSBT as the club builds it (CHAIN-07): the ticket input, one club
 * fee input, the new ticket output and club change. For the mock API and tests;
 * the real one comes from services/chain.
 */
export function buildTransferPsbt({ outpoint, holder, club, lockHeight, to, fee }) {
  const { txid, vout } = parseOutpoint(outpoint);
  const current = ticketWitnessScript(holder, club, lockHeight);
  const psbt = new Psbt({ network: NETWORK });
  psbt.addInput({
    hash: txid,
    index: vout,
    witnessUtxo: { script: p2wshScript(current), value: BigInt(TICKET_VALUE_SAT) },
    witnessScript: current,
  });
  const feeTxid = fee?.txid ?? bytesToHex(sha256(new TextEncoder().encode(`fee:${outpoint}`)));
  const clubScript = Uint8Array.from([0x00, 0x14, ...sha256(hexToBytes(club)).slice(0, 20)]);
  psbt.addInput({
    hash: feeTxid,
    index: fee?.vout ?? 0,
    witnessUtxo: { script: clubScript, value: BigInt(fee?.value ?? 20_000) },
  });
  psbt.addOutput({
    script: p2wshScript(ticketWitnessScript(to, club, lockHeight)),
    value: BigInt(TICKET_VALUE_SAT),
  });
  psbt.addOutput({ script: clubScript, value: BigInt((fee?.value ?? 20_000) - 500) });
  return { psbt: psbt.toBase64(), txid: unsignedTxid(psbt) };
}

/** Mock/test helper: does the PSBT carry a valid holder signature on the ticket input? */
export function holderSignatureValid(base64, outpoint, holderPubkey) {
  const psbt = parsePsbt(base64);
  const { txid, vout } = parseOutpoint(outpoint);
  const index = psbt.txInputs.findIndex((i) => txidOf(i.hash) === txid && i.index === vout);
  if (index < 0) return false;
  const sigs = psbt.data.inputs[index].partialSig ?? [];
  if (!sigs.some((s) => bytesToHex(s.pubkey) === holderPubkey)) return false;
  try {
    return psbt.validateSignaturesOfInput(
      index,
      (pubkey, msghash, signature) => secp256k1.verify(signature, msghash, pubkey, { prehash: false }),
      hexToBytes(holderPubkey),
    );
  } catch {
    return false;
  }
}

export { unsignedTxid };
