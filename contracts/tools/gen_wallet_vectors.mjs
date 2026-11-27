// Regenerate contracts/test-vectors/wallet-gate-v1.json with the wallet's own code (WALLET-09).
//
//   node contracts/tools/gen_wallet_vectors.mjs
//
// gate-v1.json is made by the Python reference (gen_gate_vectors.py) and the
// wallet checks that it reproduces it. This file goes the other way: the wallet
// derives its key from a phrase and signs a set of edge-case challenges exactly as
// it does at a gate (signWithWallet), and the API must accept every answer
// (tests/api/test_wallet_vectors.py). tests/wallet/contractVectors.test.js checks
// that this file is what the wallet produces today, so neither side can drift.
//
// The phrase is the BIP39 test phrase: TEST ONLY, never fund its keys.
// Output is deterministic (RFC 6979), so re-running yields an identical file.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeCompactResponse } from "../../packages/ui/src/gatePayload.js";
import { signWithWallet } from "../../apps/wallet/src/gate/gateMessage.js";
import { DEFAULT_HOLDER_PATH, deriveHolderPublicKey } from "../../apps/wallet/src/keys/keys.js";

export const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const txid = (byte) => byte.repeat(32);
const nonce = (byte) => byte.repeat(32);

// Each case: a challenge as a gate would issue it and the ticket the wallet holds.
export const CASES = [
  {
    description: "a typical gate: 60 s window, first mint output, not yet transferred",
    challenge: { event_id: "bahar-senligi-2027", gate_id: "kuzey-1", nonce: nonce("3c"), issued_at: 1810000000, expires_at: 1810000060 },
    ticket: { id: `${txid("a1")}:0`, outpoint: `${txid("b2")}:0` },
  },
  {
    description: "the longest ids the format allows, upper case and underscores",
    challenge: {
      event_id: `${"Konser_2027-".repeat(5)}ABCD`,
      gate_id: `G_${"9".repeat(62)}`,
      nonce: nonce("00"),
      issued_at: 1810000000,
      expires_at: 1810000060,
    },
    ticket: { id: `${txid("c3")}:299`, outpoint: `${txid("d4")}:0` },
  },
  {
    description: "the longest window (120 s) and a ten-digit vout",
    challenge: { event_id: "caz-gecesi", gate_id: "south-2", nonce: nonce("ff"), issued_at: 1810000100, expires_at: 1810000220 },
    ticket: { id: `${txid("e5")}:4294967295`, outpoint: `${txid("f6")}:1` },
  },
  {
    description: "the shortest window (1 s)",
    challenge: { event_id: "kisa", gate_id: "g", nonce: nonce("7e"), issued_at: 1810000300, expires_at: 1810000301 },
    ticket: { id: `${txid("17")}:3`, outpoint: `${txid("28")}:0` },
  },
  {
    description: "a ticket that was never moved: outpoint equals the mint outpoint",
    challenge: { event_id: "bahar-senligi-2027", gate_id: "kuzey-1", nonce: nonce("5a"), issued_at: 1810000400, expires_at: 1810000460 },
    ticket: { id: `${txid("39")}:7`, outpoint: `${txid("39")}:7` },
  },
  {
    description: "a date past 2038 (Unix seconds above 2^31)",
    challenge: { event_id: "gelecek", gate_id: "kuzey-1", nonce: nonce("c0"), issued_at: 4102444800, expires_at: 4102444860 },
    ticket: { id: `${txid("4a")}:0`, outpoint: `${txid("5b")}:2` },
  },
];

function memoryStore(record) {
  return { load: async () => record };
}

export async function walletVectors() {
  const publicKey = await deriveHolderPublicKey(PHRASE, { path: DEFAULT_HOLDER_PATH });
  const store = memoryStore({ mnemonic: PHRASE, path: DEFAULT_HOLDER_PATH, publicKey });
  const cases = [];
  for (const { description, challenge: fields, ticket } of CASES) {
    const challenge = { v: 1, type: "gate-challenge", ...fields };
    const now = () => challenge.issued_at * 1000; // the wallet signs as the QR appears
    const response = await signWithWallet(store, challenge, ticket, { now });
    cases.push({ description, challenge, ticket, response, qr_text: encodeCompactResponse(response) });
  }
  return {
    format: "gate-message-v1",
    source: "apps/wallet signWithWallet (contracts/tools/gen_wallet_vectors.mjs)",
    note: "The phrase is the BIP39 test phrase: TEST ONLY. Never fund its keys.",
    mnemonic: PHRASE,
    path: DEFAULT_HOLDER_PATH,
    pubkey: publicKey,
    cases,
  };
}

export const OUT = fileURLToPath(new URL("../test-vectors/wallet-gate-v1.json", import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(OUT, `${JSON.stringify(await walletVectors(), null, 2)}\n`);
  console.log(`wrote ${OUT}`);
}
