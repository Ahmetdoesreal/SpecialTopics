// WALLET-09: the wallet against the shared vectors in contracts/, both ways.
//
// - gate-v1.json (made by the Python reference): the wallet's own answer check
//   (verifyGateResponse) reaches the API's verdict on every valid and invalid
//   answer, for the checks that need no gate state.
// - wallet-gate-v1.json (made by the wallet): the file is exactly what the wallet
//   signs today; its challenges and answers fit the contract's schemas, and
//   tests/api/test_wallet_vectors.py has the API accept every answer.
import Ajv2020 from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { walletVectors } from "../../contracts/tools/gen_wallet_vectors.mjs";
import {
  buildMessage,
  messageDigest,
  readChallenge,
  signWithWallet,
  verifyGateResponse,
} from "../../apps/wallet/src/gate/gateMessage.js";
import { decodeCompactResponse, expandCompactResponse } from "../../packages/ui/src/gatePayload.js";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
const read = (path) => JSON.parse(readFileSync(resolve(contracts, path), "utf8"));
const reference = read("test-vectors/gate-v1.json");
const signed = read("test-vectors/wallet-gate-v1.json");

const ajv = new Ajv2020({ strict: false, allErrors: true });
const challengeSchema = ajv.compile(read("schemas/gate-challenge.schema.json"));
const responseSchema = read("schemas/gate-response.schema.json");
ajv.addSchema(responseSchema);
const validResponse = ajv.compile(responseSchema);

const hex = (bytes) => Buffer.from(bytes).toString("hex");

describe("the reference vectors (gate-v1.json)", () => {
  it.each(reference.valid.map((v) => [v.description, v]))("accepts %s", (_d, vector) => {
    expect(verifyGateResponse(vector.response)).toEqual({ ok: true });
    expect(hex(buildMessage(vector.response))).toBe(vector.message_hex);
    expect(hex(messageDigest(vector.response))).toBe(vector.digest_hex);
  });

  it.each(reference.invalid.map((v) => [v.description, v]))("refuses %s like the API", (_d, vector) => {
    expect(verifyGateResponse(vector.response)).toEqual({ ok: false, reason: vector.expected_reason });
  });

  it("refuses what is not an answer at all", () => {
    const { response } = reference.valid[0];
    for (const broken of [
      null,
      [],
      "text",
      { ...response, extra: 1 },
      { ...response, type: "gate-challenge" },
      { ...response, pubkey: `04${"11".repeat(32)}` },
      { ...response, sig: response.sig.toUpperCase() },
      { ...response, issued_at: -1 },
      { ...response, expires_at: "1810000060" },
    ]) {
      expect(verifyGateResponse(broken).ok, JSON.stringify(broken)).toBe(false);
    }
    const missing = Object.fromEntries(Object.entries(response).filter(([key]) => key !== "pubkey"));
    expect(verifyGateResponse(missing)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("the wallet-signed vectors (wallet-gate-v1.json)", () => {
  it("are exactly what the wallet signs today (regenerate: node contracts/tools/gen_wallet_vectors.mjs)", async () => {
    expect(await walletVectors()).toEqual(signed);
  });

  it.each(signed.cases.map((c) => [c.description, c]))("%s", async (_d, vector) => {
    const { challenge, ticket, response, qr_text: qrText } = vector;
    // The challenge is one a gate may issue and the wallet will sign.
    expect(challengeSchema(challenge), JSON.stringify(challengeSchema.errors)).toBe(true);
    expect(readChallenge(JSON.stringify(challenge), challenge.issued_at)).toEqual({ ok: true, challenge });
    // The answer fits the contract, is signed by the vector's key and passes the gate's checks.
    expect(validResponse(response), JSON.stringify(validResponse.errors)).toBe(true);
    expect(response.pubkey).toBe(signed.pubkey);
    expect(response.ticket_id).toBe(ticket.id);
    expect(response.outpoint).toBe(ticket.outpoint);
    expect(verifyGateResponse(response)).toEqual({ ok: true });
    // The compact QR gives the gate back the same answer.
    expect(expandCompactResponse(decodeCompactResponse(qrText), challenge)).toEqual(response);
  });

  it("refuses to sign when the result would not verify", async () => {
    const vector = signed.cases[0];
    const store = { load: async () => ({ mnemonic: signed.mnemonic, path: signed.path, publicKey: signed.pubkey }) };
    const now = () => vector.challenge.issued_at * 1000;
    // A ticket id the gate would call malformed is refused before any key is used.
    await expect(signWithWallet(store, vector.challenge, { id: "x", outpoint: "y" }, { now })).rejects.toThrow();
    // A challenge whose ids break the format cannot yield an answer the gate takes.
    const bad = { ...vector.challenge, event_id: "a\nb" };
    await expect(signWithWallet(store, bad, vector.ticket, { now })).rejects.toMatchObject({ reason: "sign_failed" });
  });
});
