// @vitest-environment jsdom
// WALLET-14: after the CLTV lock the holder takes the ticket into a plain output of their own key.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Transaction, payments } from "bitcoinjs-lib";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_LOCK_HEIGHT, createMockWalletApi } from "../../apps/wallet/src/api/mockWalletApi.js";
import { ApiError, createWalletApi } from "../../apps/wallet/src/api/walletApi.js";
import { SouvenirControl, souvenirErrorText } from "../../apps/wallet/src/souvenir/SouvenirControl.jsx";
import {
  DUST_LIMIT_SAT,
  SEQUENCE_CLTV,
  SouvenirError,
  blocksToText,
  buildSouvenirTx,
  checkSouvenirStatus,
  souvenirSpendProblem,
} from "../../apps/wallet/src/souvenir/souvenirTx.js";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";
import { ticketBlock } from "../../apps/wallet/src/transfers/transferRules.js";
import { ticketWitnessScript } from "../../apps/wallet/src/transfers/transferPsbt.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(resolve(here, "fixtures/souvenir_tx.json"), "utf8"));
const PRIVATE = hexToBytes(FIXTURE.holder_secret_hex);
const HOLDER = FIXTURE.status.holder_pubkey;
const STATUS = FIXTURE.status;

const problemFor = (hex, status = STATUS) =>
  souvenirSpendProblem(hex, {
    outpoint: status.outpoint,
    witnessScriptHex: status.witness_script_hex,
    lockHeight: status.lock_height,
    tipHeight: status.tip_height,
    holderPubkey: status.holder_pubkey,
  });

afterEach(cleanup);

describe("buildSouvenirTx", () => {
  it("is deterministic and matches the fixture the API test checks", () => {
    const built = buildSouvenirTx(STATUS, { privateKey: PRIVATE, feeRate: FIXTURE.fee_rate });
    expect(built).toEqual({ hex: FIXTURE.hex, txid: FIXTURE.txid, feeSat: FIXTURE.feeSat, valueSat: FIXTURE.valueSat });
  });

  it("spends the ticket on the holder-only path to the holder's own key", () => {
    const { hex, feeSat, valueSat } = buildSouvenirTx(STATUS, { privateKey: PRIVATE });
    const tx = Transaction.fromHex(hex);
    expect(tx.ins).toHaveLength(1);
    expect(bytesToHex(Uint8Array.from(tx.ins[0].hash).reverse())).toBe("bb".repeat(32));
    expect(tx.ins[0].sequence).toBe(SEQUENCE_CLTV);
    expect(tx.locktime).toBe(STATUS.tip_height);
    expect(tx.ins[0].witness.map((w) => w.length)).toEqual([
      expect.any(Number),
      0,
      hexToBytes(STATUS.witness_script_hex).length,
    ]);
    const own = payments.p2wpkh({ pubkey: hexToBytes(HOLDER) }).output;
    expect(tx.outs).toHaveLength(1);
    expect(bytesToHex(tx.outs[0].script)).toBe(bytesToHex(own));
    expect(Number(tx.outs[0].value)).toBe(valueSat);
    expect(feeSat + valueSat).toBe(1000);
    expect(feeSat).toBeGreaterThanOrEqual(tx.virtualSize() * 2);
    expect(problemFor(hex)).toBeNull();
  });

  it("refuses a fee that would leave dust", () => {
    expect(() => buildSouvenirTx(STATUS, { privateKey: PRIVATE, feeRate: 6 })).toThrow(
      expect.objectContaining({ code: "fee_too_high" }),
    );
    const { valueSat } = buildSouvenirTx(STATUS, { privateKey: PRIVATE, feeRate: 5 });
    expect(valueSat).toBeGreaterThanOrEqual(DUST_LIMIT_SAT);
    expect(() => buildSouvenirTx(STATUS, { privateKey: PRIVATE, feeRate: 0 })).toThrow(SouvenirError);
  });
});

describe("checkSouvenirStatus: nothing from the server is signed unchecked", () => {
  const other = bytesToHex(secp256k1.getPublicKey(new Uint8Array(32).fill(0x22), true));
  it.each([
    ["not_my_ticket", { holder_pubkey: other }],
    ["already_released", { released_txid: "cc".repeat(32) }],
    ["wrong_value", { value_sat: 5000 }],
    ["wrong_script", { witness_script_hex: bytesToHex(ticketWitnessScript(other, FIXTURE.club_pubkey, STATUS.lock_height)) }],
    ["wrong_script", { lock_height: STATUS.lock_height + 1 }],
    ["wrong_script", { witness_script_hex: "zz" }],
    ["lock_not_open", { tip_height: STATUS.lock_height - 1 }],
  ])("%s", (code, change) => {
    expect(() => checkSouvenirStatus({ ...STATUS, ...change }, HOLDER)).toThrow(expect.objectContaining({ code }));
  });
});

describe("souvenirSpendProblem (the server's checks)", () => {
  function tampered(edit) {
    const tx = Transaction.fromHex(FIXTURE.hex);
    edit(tx);
    return tx.toHex();
  }
  it.each([
    ["invalid_tx", () => "zz"],
    ["not_this_ticket", () => tampered((tx) => (tx.ins[0].index = 1))],
    ["not_holder_only", () => tampered((tx) => (tx.ins[0].witness[1] = Uint8Array.of(1)))],
    ["bad_locktime", () => tampered((tx) => (tx.locktime = STATUS.lock_height - 1))],
    ["bad_locktime", () => tampered((tx) => (tx.ins[0].sequence = 0xffffffff))],
    ["no_output", () => tampered((tx) => (tx.outs[0].value = 1001n))],
    ["bad_signature", () => tampered((tx) => (tx.outs[0].value = 700n))],
  ])("%s", (code, make) => {
    expect(problemFor(make())).toBe(code);
  });
});

describe("rules and texts", () => {
  it("a released ticket cannot be transferred", () => {
    const ticket = { status: "assigned", holder_pubkey: HOLDER, transfer_count: 0, released_txid: "dd".repeat(32) };
    expect(ticketBlock(ticket, { max_transfers: 3 })).toBe("ticket_released");
  });

  it("turns blocks into time", () => {
    expect(blocksToText(1)).toBe("yaklaşık 10 dakika");
    expect(blocksToText(18)).toBe("yaklaşık 3 saat");
    expect(blocksToText(288)).toBe("yaklaşık 2 gün");
  });

  it("explains refusals", () => {
    const err = (status, code) => new ApiError(status, { code });
    expect(souvenirErrorText(err(409, "lock_not_open"))).toMatch(/kilidi/);
    expect(souvenirErrorText(err(409, "output_spent"))).toMatch(/harcanmış/);
    expect(souvenirErrorText(err(422, "invalid_tx"))).toMatch(/kabul etmedi/);
    expect(souvenirErrorText(err(502, "chain_error"))).toMatch(/Zincire/);
    expect(souvenirErrorText(new SouvenirError("wrong_script", "x"))).toMatch(/imzalanmadı/);
  });
});

describe("HTTP client", () => {
  it("calls the contract paths", async () => {
    const calls = [];
    const fetch = vi.fn(async (url, init) => {
      calls.push([url, init.method ?? "GET", init.body ?? null]);
      return new Response("{}", { status: 200 });
    });
    const api = createWalletApi({ fetch });
    await api.getSouvenir("a:1");
    await api.releaseSouvenir("a:1", "00ff");
    expect(calls).toEqual([
      ["/api/tickets/a%3A1/souvenir", "GET", null],
      ["/api/tickets/a%3A1/souvenir", "POST", JSON.stringify({ tx_hex: "00ff" })],
    ]);
  });
});

// --- the card --------------------------------------------------------------------

const NOW = Date.parse("2027-06-01T12:00:00Z");
const EVENT = {
  id: "bahar",
  name: "Bahar Şenliği",
  venue: "Amfi",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  price: 10000,
  resale_cap: 10000,
  currency: "TRY",
};
const TICKET = {
  id: `${"aa".repeat(32)}:1`,
  event_id: "bahar",
  outpoint: `${"bb".repeat(32)}:0`,
  status: "used",
  holder_pubkey: HOLDER,
  transfer_count: 0,
  checked_in_at: "2027-05-14T15:30:00Z",
  lock_height: MOCK_LOCK_HEIGHT,
};

function mockApi(tip) {
  return createMockWalletApi({ tickets: [TICKET], events: [EVENT], tipHeight: () => tip.height });
}

async function showList(api, signSouvenir) {
  render(<TicketList api={api} publicKey={HOLDER} now={() => NOW} signSouvenir={signSouvenir} />);
  await act(async () => {});
  await act(async () => {});
}

const signer = () =>
  vi.fn(async (status) => buildSouvenirTx(status, { privateKey: PRIVATE }));

describe("souvenir on a past ticket", () => {
  it("counts down while the club's lock is on", async () => {
    await showList(mockApi({ height: MOCK_LOCK_HEIGHT - 18 }), signer());
    expect(screen.getByText(/18 blok sonra \(yaklaşık 3 saat\)/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hatırayı cüzdanıma al…" })).toBeNull();
  });

  it("takes the souvenir after a confirmation, and says so", async () => {
    const tip = { height: MOCK_LOCK_HEIGHT };
    const api = mockApi(tip);
    const release = vi.spyOn(api, "releaseSouvenir");
    const sign = signer();
    await showList(api, sign);
    fireEvent.click(screen.getByRole("button", { name: "Hatırayı cüzdanıma al…" }));
    expect(screen.getByText(/devredilemez ve kapıda kullanılamaz/)).toBeTruthy();
    expect(sign).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İmzala ve gönder" })));
    expect(sign).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(TICKET.id, expect.stringMatching(/^[0-9a-f]+$/));
    expect(screen.getByText("Hatıra cüzdanınızda.")).toBeTruthy();
    expect(screen.getByText(/yalnızca sizin anahtarınızda \(ücret \d+ sat\)/)).toBeTruthy();
    const status = await api.getSouvenir(TICKET.id);
    expect(status.released_txid).toMatch(/^[0-9a-f]{64}$/);
    await expect(api.releaseSouvenir(TICKET.id, "00")).rejects.toMatchObject({ problem: { code: "already_released" } });
  });

  it("shows a refusal and keeps the ticket", async () => {
    const api = mockApi({ height: MOCK_LOCK_HEIGHT + 1 });
    api.releaseSouvenir = vi.fn().mockRejectedValue(new ApiError(502, { code: "chain_error" }));
    await showList(api, signer());
    fireEvent.click(screen.getByRole("button", { name: "Hatırayı cüzdanıma al…" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "İmzala ve gönder" })));
    expect(screen.getByText("Hatıra alınamadı.")).toBeTruthy();
    expect(screen.getByText(/Zincire gönderilemedi/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hatırayı cüzdanıma al…" })).toBeTruthy();
  });

  it("says when the souvenir is already in the wallet", async () => {
    const api = createMockWalletApi({
      tickets: [{ ...TICKET, released_txid: "ee".repeat(32) }],
      events: [EVENT],
      tipHeight: () => MOCK_LOCK_HEIGHT + 100,
    });
    await showList(api, signer());
    expect(screen.getByText(/Hatıra bilet yalnızca sizin anahtarınızda/)).toBeTruthy();
  });

  it("shows nothing for a void ticket", async () => {
    const api = { getSouvenir: vi.fn().mockRejectedValue(new ApiError(409, { code: "ticket_void" })) };
    render(<SouvenirControl api={api} ticketId={TICKET.id} signSouvenir={signer()} />);
    await act(async () => {});
    expect(document.body.textContent).toBe("");
  });

  it("offers a retry when the status cannot be read", async () => {
    const api = {
      getSouvenir: vi
        .fn()
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValue({ ...STATUS, open: false, blocks_left: 3 }),
    };
    render(<SouvenirControl api={api} ticketId={TICKET.id} signSouvenir={signer()} />);
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(screen.getByText(/3 blok sonra/)).toBeTruthy();
  });
});
