// @vitest-environment jsdom
// PANEL-05: the real mint call (Idempotency-Key), transaction status and
// resuming a slow confirmation, signet explorer links.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpApi, NETWORK_PROBLEM } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import {
  DEFAULT_EXPLORER,
  explorerBase,
  explorerTxUrl,
  shortTxid,
  txidOf,
} from "../../apps/organizer-panel/src/chain/explorer.js";
import { TxLink } from "../../apps/organizer-panel/src/chain/TxLink.jsx";
import { MintPanel, newMintKey } from "../../apps/organizer-panel/src/mint/MintPanel.jsx";
import { openapi } from "./contract.js";

const INPUT = {
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 25000,
};
const TXID = "ab".repeat(32);
const STEP = 1000;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("explorer links", () => {
  it("defaults to mempool.space signet and can be configured or turned off", () => {
    expect(explorerBase({})).toBe(DEFAULT_EXPLORER);
    expect(DEFAULT_EXPLORER).toBe("https://mempool.space/signet/tx/");
    expect(explorerBase({ VITE_SIGNET_EXPLORER: "https://explorer.example/signet/tx" })).toBe(
      "https://explorer.example/signet/tx/",
    );
    expect(explorerBase({ VITE_SIGNET_EXPLORER: "none" })).toBeNull();
    expect(explorerBase({ VITE_SIGNET_EXPLORER: "javascript:alert(1)" })).toBeNull();
    expect(explorerBase({ VITE_SIGNET_EXPLORER: "not a url" })).toBeNull();
  });

  it("links only real txids", () => {
    expect(explorerTxUrl(TXID, DEFAULT_EXPLORER)).toBe(`${DEFAULT_EXPLORER}${TXID}`);
    expect(explorerTxUrl("AB".repeat(32), DEFAULT_EXPLORER)).toBeNull();
    expect(explorerTxUrl(`${TXID}/../x`, DEFAULT_EXPLORER)).toBeNull();
    expect(explorerTxUrl(TXID, null)).toBeNull();
    expect(shortTxid(TXID)).toBe("abababab…abababab");
    expect(txidOf(`${TXID}:3`)).toBe(TXID);
  });

  it("renders a safe external link with the full txid", () => {
    render(<TxLink txid={TXID} base={DEFAULT_EXPLORER} label="Mint işlemi" />);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe(`${DEFAULT_EXPLORER}${TXID}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("aria-label")).toContain(TXID);
    expect(document.querySelector(".ct-txid__hash").getAttribute("title")).toBe(TXID);
  });

  it("shows the id without a link when there is no explorer (regtest)", () => {
    render(<TxLink txid={TXID} base={null} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("abababab…abababab")).toBeTruthy();
  });
});

describe("mint call", () => {
  it("sends the Idempotency-Key the contract documents", async () => {
    const calls = [];
    const fetch = vi.fn(async (url, init) => {
      calls.push(init);
      return new Response(JSON.stringify({ event_id: "e", status: "pending", ticket_count: 1, txid: null }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    });
    const api = createHttpApi({ fetch, getToken: () => "t" });
    await api.mintEvent("e", { idempotencyKey: "mint-e-1" });
    await api.mintEvent("e");
    expect(calls[0].headers["Idempotency-Key"]).toBe("mint-e-1");
    expect(calls[1].headers["Idempotency-Key"]).toBeUndefined();
    const header = openapi.paths["/events/{event_id}/mint"].post.parameters.find(
      (p) => p.name === "Idempotency-Key",
    );
    expect(header.in).toBe("header");
    expect(new RegExp(header.schema.pattern).test(newMintKey("bahar-senligi-2027"))).toBe(true);
  });

  it("the mock replays a keyed request and refuses other ones", async () => {
    vi.useFakeTimers();
    const api = createMockApi({ mintStepMs: STEP, latencyMs: 0 });
    const { id } = await api.createEvent(INPUT);
    const first = await api.mintEvent(id, { idempotencyKey: "k1" });
    const again = await api.mintEvent(id, { idempotencyKey: "k1" });
    expect(again).toEqual(first);
    expect(again.idempotencyKey).toBeUndefined();
    await expect(api.mintEvent(id, { idempotencyKey: "k2" })).rejects.toMatchObject({ status: 409 });
    await expect(api.mintEvent(id)).rejects.toMatchObject({ status: 409 });
  });
});

describe("MintPanel with keys and status", () => {
  beforeEach(() => vi.useFakeTimers());
  const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function setup({ api = createMockApi({ mintStepMs: STEP }), ...props } = {}) {
    const draft = await api.createEvent(INPUT);
    const keys = [];
    const makeKey = (eventId) => {
      keys.push(`key-${eventId}-${keys.length}`);
      return keys.at(-1);
    };
    render(
      <MintPanel api={api} events={[draft]} pollMs={250} makeKey={makeKey} explorer={DEFAULT_EXPLORER} {...props} />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    return { api, draft, keys };
  }

  it("sends a key and links the mint transaction", async () => {
    const { api, keys } = await setup();
    const mint = vi.spyOn(api, "mintEvent");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    expect(mint).toHaveBeenCalledWith(expect.any(String), { idempotencyKey: keys[0] });
    await advance(STEP + 250);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toMatch(/^https:\/\/mempool\.space\/signet\/tx\/[0-9a-f]{64}$/);
    expect(screen.getByText(/Onay bekleniyor/)).toBeTruthy();
  });

  it("retries a lost answer with the same key", async () => {
    const api = createMockApi({ mintStepMs: STEP });
    const real = api.mintEvent.bind(api);
    let lose = true;
    const seen = [];
    api.mintEvent = async (id, options) => {
      seen.push(options.idempotencyKey);
      const job = await real(id, options); // the server did the work...
      if (lose) {
        lose = false;
        throw new ApiError({ ...NETWORK_PROBLEM, detail: "connection reset" }); // ...the answer was lost
      }
      return job;
    };
    await setup({ api });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    expect(screen.getByText(/iki kez mint yapılmaz/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Tekrar dene" })));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(screen.getByLabelText("Mint ilerlemesi")).toBeTruthy();
  });

  it("offers to check again when the confirmation is slow, with the same key", async () => {
    const api = createMockApi({ mintStepMs: STEP });
    const { keys } = await setup({ api, slowAfterPolls: 3 });
    // Keep the mint broadcast: confirmation never comes in this test.
    const getEvent = api.getEvent.bind(api);
    api.getEvent = async (id) => ({ ...(await getEvent(id)), status: "minting", mint_txid: TXID });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    expect(screen.queryByText("Onay gecikiyor.")).toBeNull();
    await advance(4 * 250);
    expect(screen.getByText("Onay gecikiyor.")).toBeTruthy();
    const mint = vi.spyOn(api, "mintEvent");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Durumu yeniden sorgula" })));
    expect(mint).toHaveBeenCalledWith(expect.any(String), { idempotencyKey: keys[0] });
    expect(screen.getByText(/Sunucu işi yeniden izliyor/)).toBeTruthy();
  });

  it("explains a 409 on check-again as a mint already being watched", async () => {
    const api = createMockApi({ mintStepMs: STEP });
    await setup({ api, slowAfterPolls: 1 });
    const getEvent = api.getEvent.bind(api);
    api.getEvent = async (id) => ({ ...(await getEvent(id)), status: "minting", mint_txid: TXID });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    await advance(2 * 250);
    api.mintEvent = async () => {
      throw new ApiError({ status: 409, code: "event_not_draft", title: "Conflict", type: "/problems/conflict" });
    };
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Durumu yeniden sorgula" })));
    expect(screen.getByText(/zaten izliyor/)).toBeTruthy();
  });

  it("starts a failed mint again with a new key", async () => {
    const { keys } = await setup({ api: createMockApi({ mintStepMs: STEP, mintFailure: true }) });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    await advance(STEP + 250);
    fireEvent.click(screen.getByRole("button", { name: "Geri dön" }));
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mint başlat" })));
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
  });
});
