// @vitest-environment jsdom
// PANEL-04: mint start screen and simulated mint progress.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { MintPanel } from "../../apps/organizer-panel/src/mint/MintPanel.jsx";
import {
  TICKET_OUTPUT_SAT,
  formatSats,
  mintOutputSats,
  mintStage,
  stagePercent,
} from "../../apps/organizer-panel/src/mint/mintProgress.js";
import { assertValid, validateEvent, validateMintJob, validateProblem } from "./contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const bitcoinParams = JSON.parse(
  readFileSync(resolve(here, "../../contracts/bitcoin-params.json"), "utf8"),
);

const INPUT = {
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 25000,
};
const STEP = 1000;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("mintProgress", () => {
  it("uses the contract's ticket output value", () => {
    expect(TICKET_OUTPUT_SAT).toBe(bitcoinParams.ticket_output_value_sat);
    expect(mintOutputSats(300)).toBe(300_000);
    expect(formatSats(300_000).replace(/\s/g, " ")).toBe("300.000 sat");
  });

  it.each([
    [null, {}, "idle"],
    [{ status: "draft" }, {}, "idle"],
    [{ status: "draft" }, { started: true }, "failed"],
    [{ status: "minting", mint_txid: null }, {}, "pending"],
    [{ status: "minting", mint_txid: "ab".repeat(32) }, {}, "broadcast"],
    [{ status: "minted", mint_txid: "ab".repeat(32) }, {}, "confirmed"],
    [{ status: "finished" }, {}, "confirmed"],
  ])("stage of %j %j is %s", (event, options, stage) => {
    expect(mintStage(event, options)).toBe(stage);
  });

  it("maps stages to progress", () => {
    expect([stagePercent("idle"), stagePercent("pending"), stagePercent("broadcast"), stagePercent("confirmed")])
      .toEqual([0, 33, 67, 100]);
  });
});

describe("mock mintEvent", () => {
  it("returns a contract MintJob and moves the event through every stage", async () => {
    const api = createMockApi({ mintStepMs: STEP });
    const { id } = await api.createEvent(INPUT);
    const job = await api.mintEvent(id);
    assertValid(validateMintJob, job);
    expect(job).toEqual({ event_id: id, status: "pending", ticket_count: 300, txid: null });

    const seen = [];
    for (let i = 0; i < 3; i += 1) {
      const event = await api.getEvent(id);
      assertValid(validateEvent, event);
      seen.push(mintStage(event, { started: true }));
      await vi.advanceTimersByTimeAsync(STEP);
    }
    expect(seen).toEqual(["pending", "broadcast", "confirmed"]);
    const done = await api.getEvent(id);
    expect(done.mint_txid).toMatch(/^[0-9a-f]{64}$/);
    expect(api.mintJob(id)).toMatchObject({ status: "confirmed", txid: done.mint_txid });
    assertValid(validateMintJob, api.mintJob(id));
  });

  it("refuses to mint twice or a missing event with problem+json", async () => {
    const api = createMockApi({ mintStepMs: STEP });
    const { id } = await api.createEvent(INPUT);
    await api.mintEvent(id);
    const conflict = await api.mintEvent(id).catch((error) => error);
    expect(conflict).toBeInstanceOf(ApiError);
    expect(conflict.status).toBe(409);
    assertValid(validateProblem, conflict.problem);
    const missing = await api.mintEvent("nope").catch((error) => error);
    expect(missing.status).toBe(404);
    assertValid(validateProblem, missing.problem);
  });

  it("falls back to draft when minting fails", async () => {
    const api = createMockApi({ mintStepMs: STEP, mintFailure: true });
    const { id } = await api.createEvent(INPUT);
    await api.mintEvent(id);
    await vi.advanceTimersByTimeAsync(STEP);
    const event = await api.getEvent(id);
    expect(event).toMatchObject({ status: "draft", mint_txid: null });
    expect(api.mintJob(id).status).toBe("failed");
    assertValid(validateMintJob, api.mintJob(id));
  });
});

async function setup(options = {}) {
  const api = createMockApi({ mintStepMs: STEP, ...options });
  const draft = await api.createEvent(INPUT);
  const onMinted = vi.fn();
  render(<MintPanel api={api} events={[draft]} pollMs={250} onMinted={onMinted} />);
  return { api, draft, onMinted };
}

const confirmBox = () => screen.getByRole("checkbox");
const startButton = () => screen.getByRole("button", { name: "Mint başlat" });

describe("MintPanel", () => {
  it("asks for a draft event first", () => {
    render(<MintPanel api={createMockApi()} events={[{ ...INPUT, id: "x", status: "minted" }]} />);
    expect(screen.getByText("Mint için önce bir taslak etkinlik oluşturun.")).toBeTruthy();
  });

  it("shows ticket count and locked amount and needs explicit confirmation", async () => {
    const { api } = await setup();
    const mint = vi.spyOn(api, "mintEvent");
    expect(screen.getByText("300")).toBeTruthy();
    expect(screen.getByText(/300\.000 sat/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(startButton());
    expect(mint).not.toHaveBeenCalled();
    fireEvent.click(confirmBox());
    expect(startButton().disabled).toBe(false);
  });

  it("follows a mint to completion", async () => {
    const { draft, onMinted } = await setup();
    fireEvent.click(confirmBox());
    await act(async () => fireEvent.click(startButton()));
    const bar = screen.getByLabelText("Mint ilerlemesi");
    expect(bar.getAttribute("value")).toBe("33");
    expect(screen.getByText("İstek alındı", { selector: "p" })).toBeTruthy();
    // PANEL-17: each stage is a dot; a finished one says so to a screen reader.
    const stages = [...document.querySelectorAll(".panel__stages li")];
    expect(stages.map((li) => li.dataset.done)).toEqual(["true", "false", "false"]);
    expect(stages[0].textContent).toBe("Tamamlandı: İstek alındı");
    expect(document.querySelector(".panel__stages").textContent).not.toContain("✓");

    await advance(STEP + 250);
    expect(bar.getAttribute("value")).toBe("67");
    const txid = document.querySelector(".ct-txid__hash").getAttribute("title");
    expect(txid).toMatch(/^[0-9a-f]{64}$/);

    await advance(STEP + 250);
    expect(bar.getAttribute("value")).toBe("100");
    expect(screen.getByText("Mint tamamlandı.")).toBeTruthy();
    expect(onMinted).toHaveBeenCalledWith(expect.objectContaining({ id: draft.id, status: "minted", mint_txid: txid }));
    expect(screen.getByRole("button", { name: "Başka etkinlik" })).toBeTruthy();
  });

  it("stops polling once done and on unmount", async () => {
    const { api } = await setup();
    const poll = vi.spyOn(api, "getEvent");
    fireEvent.click(confirmBox());
    await act(async () => fireEvent.click(startButton()));
    await advance(3 * STEP);
    const calls = poll.mock.calls.length;
    await advance(5 * STEP);
    expect(poll.mock.calls.length).toBe(calls);
    cleanup();
  });

  it("reports a failed mint", async () => {
    await setup({ mintFailure: true });
    fireEvent.click(confirmBox());
    await act(async () => fireEvent.click(startButton()));
    await advance(STEP + 250);
    expect(screen.getByRole("alert").textContent).toMatch(/Mint başarısız oldu/);
    expect(screen.queryByLabelText("Mint ilerlemesi")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Geri dön" }));
    expect(startButton()).toBeTruthy();
  });

  it("shows the API's reason when the mint cannot start", async () => {
    const { api, draft } = await setup();
    await api.mintEvent(draft.id); // already minting elsewhere
    fireEvent.click(confirmBox());
    await act(async () => fireEvent.click(startButton()));
    expect(screen.getByRole("alert").textContent).toMatch(/only draft events can be minted/);
  });
});

describe("App", () => {
  // The whole panel, every poll stepped through fake timers: ~5 s of CPU on its own,
  // so it gets more than vitest's 5 s default.
  it("shows the event's status badge and updates it while minting", { timeout: 15_000 }, async () => {
    const api = createMockApi({ mintStepMs: STEP });
    const event = await api.createEvent(INPUT);
    api.createEvent = vi.fn().mockResolvedValue(event);
    render(<App api={api} pollMs={250} />);
    fireEvent.change(screen.getByLabelText("Etkinlik adı", { exact: false }), { target: { value: INPUT.name } });
    fireEvent.change(screen.getByLabelText("Başlangıç", { exact: false }), { target: { value: "2027-05-14T18:00" } });
    fireEvent.change(screen.getByLabelText("Bitiş", { exact: false }), { target: { value: "2027-05-14T23:00" } });
    fireEvent.change(screen.getByLabelText("Kapasite", { exact: false }), { target: { value: "300" } });
    fireEvent.change(screen.getByLabelText("Fiyat", { exact: false }), { target: { value: "250" } });
    fireEvent.change(screen.getByLabelText("Yeniden satış üst sınırı", { exact: false }), { target: { value: "250" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /oluştur/i })));
    const badge = () => document.querySelector(`[data-event-id="${event.id}"] [data-status]`);
    expect(badge().textContent).toBe("Taslak");

    fireEvent.click(confirmBox());
    await act(async () => fireEvent.click(startButton()));
    await advance(250);
    expect(badge().dataset.status).toBe("minting");
    await advance(2 * STEP + 500);
    expect(badge().dataset.status).toBe("minted");
    expect(badge().textContent).toBe("Biletler hazır");
  });
});
