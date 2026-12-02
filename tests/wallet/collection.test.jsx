// @vitest-environment jsdom
// WALLET-15: export and share the collection of past tickets, leaking nothing
// the holder did not choose to share.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionActions, COLLECTION_TEXT } from "../../apps/wallet/src/collection/CollectionActions.jsx";
import {
  COLLECTION_FORMAT,
  buildCollection,
  collectionFilename,
  collectionJson,
  collectionText,
  downloadCollection,
  shareCollection,
} from "../../apps/wallet/src/collection/collection.js";
import { createDemoWalletApi } from "../../apps/wallet/src/data/demoTickets.js";
import { TicketList } from "../../apps/wallet/src/tickets/TicketList.jsx";

const KEY = "02" + "ab".repeat(32);
const NOW = Date.parse("2027-06-01T12:00:00Z");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** jsdom's Blob has no text(): read it the way a browser page would. */
const readBlob = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });

const event = (id, name, starts, ends, venue = null) => ({ id, name, venue, starts_at: starts, ends_at: ends });
const JAZZ = event("caz", "Caz Gecesi", "2027-05-14T17:00:00Z", "2027-05-14T20:30:00Z", "Mavi Salon");
const WINTER = event("kis", "Kış Konseri", "2027-02-01T17:00:00Z", "2027-02-01T20:00:00Z", "Kültür Merkezi");
const SPRING = event("bahar", "Bahar Şenliği", "2027-06-20T17:00:00Z", "2027-06-20T22:00:00Z");

function ticket(n, ev, extra = {}) {
  return {
    id: `${n.toString(16).padStart(64, "c")}:0`,
    event_id: ev.id,
    outpoint: `${"f".repeat(64)}:${n}`,
    status: "assigned",
    holder_pubkey: KEY,
    transfer_count: 0,
    checked_in_at: null,
    event: ev,
    ...extra,
  };
}

const TICKETS = [
  ticket(1, WINTER, { status: "used", checked_in_at: "2027-02-01T16:42:00Z", released_txid: "ab".repeat(32) }),
  ticket(2, JAZZ),
  ticket(3, SPRING), // upcoming: not part of the collection
];

describe("the collection", () => {
  it("lists past events newest first with attendance, check-in and souvenir", () => {
    const collection = buildCollection(TICKETS, { nowMs: NOW });
    expect(collection).toEqual({
      format: COLLECTION_FORMAT,
      exported_at: "2027-06-01T12:00:00Z",
      attended: 1,
      items: [
        {
          event: { id: "caz", name: "Caz Gecesi", venue: "Mavi Salon", starts_at: JAZZ.starts_at, ends_at: JAZZ.ends_at },
          attendance: "missed",
          checked_in_at: null,
          kept_as_souvenir: false,
        },
        {
          event: { id: "kis", name: "Kış Konseri", venue: "Kültür Merkezi", starts_at: WINTER.starts_at, ends_at: WINTER.ends_at },
          attendance: "attended",
          checked_in_at: "2027-02-01T16:42:00Z",
          kept_as_souvenir: true,
        },
      ],
    });
  });

  it("leaves out keys, outpoints and, unless asked, ticket ids", () => {
    const json = collectionJson(buildCollection(TICKETS, { nowMs: NOW }));
    for (const secret of [KEY, "f".repeat(64), TICKETS[0].id, TICKETS[0].released_txid]) {
      expect(json).not.toContain(secret);
    }
    const withIds = buildCollection(TICKETS, { nowMs: NOW, includeTicketIds: true });
    expect(withIds.items.map((i) => i.ticket_id)).toEqual([TICKETS[1].id, TICKETS[0].id]);
    expect(collectionJson(withIds)).not.toContain(KEY);
  });

  it("reads as short text and is named by its date", () => {
    const collection = buildCollection(TICKETS, { nowMs: NOW });
    const lines = collectionText(collection).split("\n");
    expect(lines[0]).toBe("Bilet koleksiyonum: 1 etkinliğe katıldım.");
    expect(lines[1]).toMatch(/^– Caz Gecesi · Mavi Salon · 14 May 2027$/);
    expect(lines[2]).toMatch(/^✓ Kış Konseri · Kültür Merkezi · 1 Şub 2027 · hatırası cüzdanımda$/);
    expect(collectionFilename(collection)).toBe("bilet-koleksiyonu-2027-06-01.json");
    expect(JSON.parse(collectionJson(collection))).toEqual(collection);
  });

  it("is empty but valid with no past events", () => {
    const collection = buildCollection([ticket(3, SPRING)], { nowMs: NOW });
    expect(collection).toMatchObject({ attended: 0, items: [] });
    expect(collectionText(collection)).toBe("Bilet koleksiyonum: 0 etkinliğe katıldım.");
  });
});

describe("sharing", () => {
  const collection = buildCollection(TICKETS, { nowMs: NOW });

  it("uses the share sheet with the JSON file where it takes files", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const nav = { share, canShare: ({ files }) => files[0].name.endsWith(".json") };
    expect(await shareCollection(collection, { navigator: nav })).toBe("shared");
    const [{ title, text, files }] = share.mock.calls[0];
    expect(title).toBe("Bilet koleksiyonum");
    expect(text).toBe(collectionText(collection));
    expect(files[0].name).toBe("bilet-koleksiyonu-2027-06-01.json");
    expect(files[0].type).toBe("application/json");
    expect(JSON.parse(await readBlob(files[0]))).toEqual(collection);
  });

  it("shares text alone where files are not taken", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    expect(await shareCollection(collection, { navigator: { share, canShare: () => false } })).toBe("shared");
    expect(share.mock.calls[0][0].files).toBeUndefined();
    expect(await shareCollection(collection, { navigator: { share } })).toBe("shared");
  });

  it("copies the text without a share sheet, or when the share sheet fails", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await shareCollection(collection, { navigator: { clipboard: { writeText } } })).toBe("copied");
    const broken = { share: vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")), clipboard: { writeText } };
    expect(await shareCollection(collection, { navigator: broken })).toBe("copied");
    expect(writeText).toHaveBeenCalledWith(collectionText(collection));
  });

  it("reports a closed share sheet as cancelled, and fails when nothing works", async () => {
    const cancel = { share: vi.fn().mockRejectedValue(new DOMException("closed", "AbortError")) };
    expect(await shareCollection(collection, { navigator: cancel })).toBe("cancelled");
    await expect(shareCollection(collection, { navigator: {} })).rejects.toThrow(/not available/);
    const denied = new DOMException("denied", "NotAllowedError");
    await expect(shareCollection(collection, { navigator: { share: vi.fn().mockRejectedValue(denied) } })).rejects.toBe(denied);
  });

  it("downloads the JSON file through a temporary link", async () => {
    const created = [];
    const url = { createObjectURL: vi.fn((blob) => (created.push(blob), "blob:1")), revokeObjectURL: vi.fn() };
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      expect(this.href).toBe("blob:1");
      expect(this.download).toBe("bilet-koleksiyonu-2027-06-01.json");
    });
    downloadCollection(collection, { URL: url });
    expect(click).toHaveBeenCalledTimes(1);
    expect(url.revokeObjectURL).toHaveBeenCalledWith("blob:1");
    expect(JSON.parse(await readBlob(created[0]))).toEqual(collection);
  });
});

describe("on the wallet screen", () => {
  it("shares and downloads from under the past events, ticket ids only when ticked", async () => {
    const share = vi.fn().mockResolvedValue("shared");
    const download = vi.fn();
    render(<CollectionActions tickets={TICKETS} nowMs={NOW} share={share} download={download} />);
    const group = screen.getByRole("group", { name: "Koleksiyonu paylaş" });
    expect(within(group).getByText(/Bilet koleksiyonum: 1 etkinliğe katıldım\./)).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Koleksiyonu paylaş" })));
    expect(share.mock.calls[0][0].items.every((i) => !("ticket_id" in i))).toBe(true);
    expect(screen.getByRole("status").textContent).toContain(COLLECTION_TEXT.shared);

    fireEvent.click(screen.getByRole("checkbox", { name: /Bilet kimliklerini ekle/ }));
    fireEvent.click(screen.getByRole("button", { name: "Dosya olarak indir" }));
    expect(download.mock.calls[0][0].items.map((i) => i.ticket_id)).toEqual([TICKETS[1].id, TICKETS[0].id]);
    expect(screen.getByRole("status").textContent).toContain(COLLECTION_TEXT.downloaded);
  });

  it.each([
    ["copied", "status"],
    ["cancelled", "status"],
  ])("says when the text was %s", async (outcome, role) => {
    render(<CollectionActions tickets={TICKETS} nowMs={NOW} share={vi.fn().mockResolvedValue(outcome)} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Koleksiyonu paylaş" })));
    expect(screen.getByRole(role).textContent).toContain(COLLECTION_TEXT[outcome]);
  });

  it("suggests the file when sharing fails", async () => {
    render(<CollectionActions tickets={TICKETS} nowMs={NOW} share={vi.fn().mockRejectedValue(new Error("x"))} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Koleksiyonu paylaş" })));
    expect(screen.getByRole("alert").textContent).toContain(COLLECTION_TEXT.failed);
  });

  it("appears in the past events of the wallet's ticket list", async () => {
    const api = createDemoWalletApi({ now: () => NOW });
    render(<TicketList api={api} publicKey={KEY} onCheckIn={vi.fn()} onTransfer={vi.fn()} now={() => NOW} />);
    const past = await screen.findByRole("region", { name: "Geçmiş etkinlikler" });
    const group = within(past).getByRole("group", { name: "Koleksiyonu paylaş" });
    expect(within(group).getByText(/Bilet koleksiyonum: 1 etkinliğe katıldım\./)).toBeTruthy();
    expect(within(group).getByText(/✓ Kış Konseri · Kültür Merkezi/)).toBeTruthy();
    expect(within(group).getByText(/– Caz Gecesi · Mavi Salon/)).toBeTruthy();
  });
});
