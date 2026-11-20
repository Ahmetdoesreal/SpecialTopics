// @vitest-environment jsdom
// WALLET-11: check and sign the transfer PSBT with bitcoinjs-lib, send it to the API.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Psbt, networks } from "bitcoinjs-lib";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { MOCK_CLUB_PUBKEY, createMockWalletApi } from "../../apps/wallet/src/api/mockWalletApi.js";
import { ApiError, NetworkError, createWalletApi } from "../../apps/wallet/src/api/walletApi.js";
import { deriveHolderKey } from "../../apps/wallet/src/keys/keys.js";
import { TransferForm } from "../../apps/wallet/src/transfers/TransferForm.jsx";
import {
  PsbtCheckError,
  buildTransferPsbt,
  checkTransferPsbt,
  holderSignatureValid,
  p2wshScript,
  parseTicketScript,
  signTransferPsbt,
  signTransferWithWallet,
  ticketWitnessScript,
  unsignedTxid,
} from "../../apps/wallet/src/transfers/transferPsbt.js";

const contracts = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts");
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(parse(readFileSync(resolve(contracts, "openapi.yaml"), "utf8")), "openapi");
const validRequest = ajv.getSchema("openapi#/components/schemas/TransferRequest");

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BUYER = "03c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const OTHER = "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const OUTPOINT = `${"f0".repeat(32)}:1`;
const LOCK = 250_123;

let mine; // { publicKey, privateKey }
beforeAll(async () => {
  mine = await deriveHolderKey(PHRASE);
});
afterEach(cleanup);

const EVENT = {
  id: "bahar-senligi-2027",
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 20000,
  status: "minted",
  max_transfers: 3,
  mint_txid: "e1".repeat(32),
};
const ticket = () => ({
  id: `${"e1".repeat(32)}:4`,
  event_id: EVENT.id,
  outpoint: OUTPOINT,
  status: "assigned",
  holder_pubkey: mine.publicKey,
  transfer_count: 0,
  lock_height: LOCK,
  checked_in_at: null,
});

function move(overrides = {}) {
  const built = buildTransferPsbt({
    outpoint: OUTPOINT,
    holder: mine.publicKey,
    club: MOCK_CLUB_PUBKEY,
    lockHeight: LOCK,
    to: BUYER,
    ...overrides,
  });
  return { request: { to_pubkey: BUYER, txid: built.txid, psbt: built.psbt }, psbt: built.psbt };
}

describe("ticket script", () => {
  it("round-trips through the parser", () => {
    const script = ticketWitnessScript(mine.publicKey, MOCK_CLUB_PUBKEY, LOCK);
    expect(parseTicketScript(script)).toEqual({ holder: mine.publicKey, club: MOCK_CLUB_PUBKEY, lockHeight: LOCK });
    expect(p2wshScript(script)).toHaveLength(34);
  });

  it("matches services/chain's layout byte for byte", () => {
    // OP_IF <holder> OP_CHECKSIGVERIFY <club> OP_CHECKSIG OP_ELSE <lock> OP_CLTV OP_DROP <holder> OP_CHECKSIG OP_ENDIF
    const holder = "02" + "11".repeat(32);
    const club = "03" + "22".repeat(32);
    const hex = Buffer.from(ticketWitnessScript(holder, club, 500)).toString("hex");
    expect(hex).toBe(`6321${holder}ad21${club}ac6702f401b17521${holder}ac68`);
  });

  it("rejects other scripts", () => {
    expect(parseTicketScript(Uint8Array.from([0x51]))).toBeNull();
    const script = ticketWitnessScript(mine.publicKey, MOCK_CLUB_PUBKEY, LOCK);
    const tampered = Uint8Array.from(script);
    tampered[tampered.length - 2] = 0xad; // last OP_CHECKSIG -> OP_CHECKSIGVERIFY
    expect(parseTicketScript(tampered)).toBeNull();
  });
});

describe("checking the PSBT before signing", () => {
  const codeOf = (fn) => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(PsbtCheckError);
      return error.code;
    }
    return null;
  };
  const check = (psbt, request, t = ticket(), holderPubkey = mine.publicKey) =>
    codeOf(() => checkTransferPsbt(psbt, { request, ticket: t, holderPubkey }));

  it("accepts the agreed move", () => {
    const { psbt, request } = move();
    expect(check(psbt, request)).toBeNull();
  });

  it("refuses a PSBT that sends the ticket elsewhere", () => {
    const { psbt, request } = move({ to: OTHER });
    expect(check(psbt, request)).toBe("wrong_new_holder");
  });

  it("refuses a ticket this wallet does not hold", () => {
    const { psbt, request } = move({ holder: OTHER });
    expect(check(psbt, request)).toBe("not_my_ticket");
  });

  it("refuses another lock height (the souvenir date would change)", () => {
    const { psbt, request } = move({ lockHeight: LOCK + 1 });
    expect(check(psbt, request)).toBe("not_my_ticket");
  });

  it("refuses a PSBT that does not spend this ticket", () => {
    const { psbt, request } = move({ outpoint: `${"aa".repeat(32)}:0` });
    expect(check(psbt, request)).toBe("ticket_input_missing");
  });

  it("refuses a PSBT whose txid is not the request's", () => {
    const { psbt, request } = move();
    expect(check(psbt, { ...request, txid: "00".repeat(32) })).toBe("wrong_txid");
  });

  it("refuses garbage and an already signed input", () => {
    const { psbt, request } = move();
    expect(check("bm90IGEgcHNidA==", request)).toBe("invalid_psbt");
    const signed = signTransferPsbt(psbt, { request, ticket: ticket(), privateKey: mine.privateKey });
    expect(check(signed, request)).toBe("already_signed");
  });
});

describe("signing", () => {
  it("adds one valid low-S SIGHASH_ALL signature for the holder key", () => {
    const { psbt, request } = move();
    const signed = signTransferPsbt(psbt, { request, ticket: ticket(), privateKey: mine.privateKey });
    expect(holderSignatureValid(signed, OUTPOINT, mine.publicKey)).toBe(true);
    expect(holderSignatureValid(psbt, OUTPOINT, mine.publicKey)).toBe(false);
    const parsed = Psbt.fromBase64(signed, { network: networks.testnet });
    const sigs = parsed.data.inputs[0].partialSig;
    expect(sigs).toHaveLength(1);
    expect(Buffer.from(sigs[0].pubkey).toString("hex")).toBe(mine.publicKey);
    const sig = sigs[0].signature;
    expect(sig[0]).toBe(0x30); // DER
    expect(sig[sig.length - 1]).toBe(0x01); // SIGHASH_ALL
    const sLength = sig[5 + sig[3]];
    expect(sig[6 + sig[3]] & 0x80).toBe(0); // low S has no sign bit
    expect(sLength).toBeLessThanOrEqual(32);
    expect(parsed.data.inputs[1].partialSig).toBeUndefined(); // fee input is the club's
    expect(unsignedTxid(parsed)).toBe(request.txid); // signing does not change the txid
  });

  it("signs with the stored wallet key", async () => {
    const { request } = move();
    const store = { load: vi.fn(async () => ({ mnemonic: PHRASE, path: mine.path, publicKey: mine.publicKey })) };
    const signed = await signTransferWithWallet(store, request, ticket());
    expect(holderSignatureValid(signed, OUTPOINT, mine.publicKey)).toBe(true);
  });

  it("refuses when the stored key does not match its phrase", async () => {
    const { request } = move();
    const store = { load: async () => ({ mnemonic: PHRASE, path: mine.path, publicKey: OTHER }) };
    await expect(signTransferWithWallet(store, request, ticket())).rejects.toThrow(/does not match/);
  });
});

describe("API client", () => {
  it("posts the signed PSBT and reads requests", async () => {
    const calls = [];
    const fetch = vi.fn(async (url, init) => {
      calls.push([url, init?.method ?? "GET", init?.body]);
      return new Response(JSON.stringify({ id: "x", status: "completed" }), { status: 200 });
    });
    const api = createWalletApi({ fetch });
    await api.submitTransferPsbt("t 1", "cHNidP8=");
    await api.getTransfer("t 1");
    expect(calls).toEqual([
      ["/api/transfers/t%201/psbt", "POST", JSON.stringify({ psbt: "cHNidP8=" })],
      ["/api/transfers/t%201", "GET", undefined],
    ]);
  });

  it("turns 422 invalid_psbt into an ApiError", async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ status: 422, code: "invalid_psbt", title: "bad" }), { status: 422 });
    const error = await createWalletApi({ fetch }).submitTransferPsbt("x", "y").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem.code).toBe("invalid_psbt");
  });
});

describe("mock API", () => {
  it("issues contract-shaped requests with a PSBT this wallet can sign", async () => {
    const api = createMockWalletApi({ tickets: [ticket()], events: [EVENT] });
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 1000 });
    expect(validRequest(request), JSON.stringify(validRequest.errors)).toBe(true);
    const signed = signTransferPsbt(request.psbt, { request, ticket: ticket(), privateKey: mine.privateKey });
    const done = await api.submitTransferPsbt(request.id, signed);
    expect(validRequest(done), JSON.stringify(validRequest.errors)).toBe(true);
    expect(done.status).toBe("completed");
    const moved = await api.getTicket(ticket().id);
    expect(moved.holder_pubkey).toBe(BUYER);
    expect(moved.outpoint).toBe(`${request.txid}:0`);
  });

  it("refuses an unsigned PSBT", async () => {
    const api = createMockWalletApi({ tickets: [ticket()], events: [EVENT] });
    const request = await api.requestTransfer(ticket().id, { to_pubkey: BUYER, price: 1000 });
    const error = await api.submitTransferPsbt(request.id, request.psbt).catch((e) => e);
    expect(error.status).toBe(422);
    expect((await api.getTransfer(request.id)).status).toBe("pending");
  });
});

// --- the form ------------------------------------------------------------------------------

function fill(price = "150") {
  fireEvent.change(screen.getByLabelText("Alıcının cüzdan anahtarı"), { target: { value: BUYER } });
  fireEvent.change(screen.getByLabelText("Fiyat (TRY)"), { target: { value: price } });
  fireEvent.click(screen.getByRole("button", { name: "Devir isteği gönder" }));
}

function renderForm({ api, signTransfer } = {}) {
  const props = {
    ticket: { ...ticket(), event: EVENT },
    api: api ?? createMockWalletApi({ tickets: [ticket()], events: [EVENT] }),
    signTransfer:
      signTransfer ?? (async (request, t) => signTransferPsbt(request.psbt, { request, ticket: t, privateKey: mine.privateKey })),
    onClose: vi.fn(),
    onCompleted: vi.fn(),
  };
  render(<TransferForm {...props} />);
  return props;
}

describe("TransferForm with signing", () => {
  it("requests, signs, sends and shows the completed transfer", async () => {
    const props = renderForm();
    fill();
    expect(await screen.findByText("Bilet devredildi.")).toBeTruthy();
    expect(screen.getByText("Devir tamamlandı")).toBeTruthy();
    expect(props.onCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
  });

  it("shows why a flagged transfer waits", async () => {
    const api = createMockWalletApi({
      tickets: [ticket()],
      events: [EVENT],
      flagTransfer: () => [{ code: "rapid_resale", message: "moved 5 minutes ago" }],
    });
    renderForm({ api });
    fill();
    expect(await screen.findByText("Organizatör onayı bekleniyor.")).toBeTruthy();
    expect(screen.getByText("Bilet kısa süre önce el değiştirdi.")).toBeTruthy();
  });

  it("does not sign a PSBT that is not the agreed move", async () => {
    const base = createMockWalletApi({ tickets: [ticket()], events: [EVENT] });
    const submit = vi.spyOn(base, "submitTransferPsbt");
    const api = {
      ...base,
      requestTransfer: async (id, body) => {
        const request = await base.requestTransfer(id, body);
        const evil = buildTransferPsbt({ outpoint: OUTPOINT, holder: mine.publicKey, club: MOCK_CLUB_PUBKEY, lockHeight: LOCK, to: OTHER });
        return { ...request, psbt: evil.psbt };
      },
    };
    renderForm({ api });
    fill();
    expect(await screen.findByText("İşlem imzalanmadı.")).toBeTruthy();
    expect(screen.getByText(/İşlem bileti girdiğiniz alıcıya göndermiyor/)).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it("retries sending the same signature after a network error", async () => {
    const base = createMockWalletApi({ tickets: [ticket()], events: [EVENT] });
    let fail = true;
    const sent = [];
    const api = {
      ...base,
      requestTransfer: base.requestTransfer,
      submitTransferPsbt: async (id, psbt) => {
        sent.push(psbt);
        if (fail) {
          fail = false;
          throw new NetworkError(new Error("offline"));
        }
        return base.submitTransferPsbt(id, psbt);
      },
    };
    const signTransfer = vi.fn(async (request, t) =>
      signTransferPsbt(request.psbt, { request, ticket: t, privateKey: mine.privateKey }),
    );
    renderForm({ api, signTransfer });
    fill();
    expect(await screen.findByText(/Sunucuya ulaşılamadı/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" }));
    expect(await screen.findByText("Bilet devredildi.")).toBeTruthy();
    expect(signTransfer).toHaveBeenCalledTimes(1);
    expect(sent[0]).toBe(sent[1]);
  });

  it("explains a server refusal of the signed PSBT", async () => {
    const base = createMockWalletApi({ tickets: [ticket()], events: [EVENT] });
    const api = {
      ...base,
      submitTransferPsbt: async () => {
        throw new ApiError(409, { code: "ticket_changed" });
      },
    };
    renderForm({ api });
    fill();
    await waitFor(() => expect(screen.getByText(/Bilet bu arada başka bir işlemle taşındı/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Tekrar dene" })).toBeNull();
  });
});
