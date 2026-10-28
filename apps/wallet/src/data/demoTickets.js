// Contract-shaped demo data for past events (WALLET-13, v1). The wallet shows it
// when opened with ?demo, for whatever key the wallet holds. Txids are made-up
// hex; nothing here exists on chain.
import { createMockWalletApi } from "../api/mockWalletApi.js";

const DAY = 86_400_000;

// Days from "now" when each demo event starts (negative = past), and its length in hours.
const DEMO_EVENTS = [
  {
    id: "kis-konseri",
    name: "Kış Konseri",
    venue: "Kültür Merkezi",
    days: -60,
    hours: 3,
    capacity: 120,
    price: 15000,
    currency: "TRY",
    resale_cap: 15000,
    max_transfers: 3,
    mint_txid: "d1".repeat(32),
  },
  {
    id: "caz-gecesi",
    name: "Caz Gecesi",
    venue: "Mavi Salon",
    days: -20,
    hours: 3.5,
    capacity: 80,
    price: 10000,
    currency: "TRY",
    resale_cap: 8000,
    max_transfers: 3,
    mint_txid: "d2".repeat(32),
  },
  {
    id: "bahar-senligi",
    name: "Bahar Şenliği",
    venue: "Kampüs Amfi",
    days: 20,
    hours: 5,
    capacity: 300,
    price: 25000,
    currency: "TRY",
    resale_cap: 20000,
    max_transfers: 3,
    mint_txid: "d3".repeat(32),
  },
];

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function eventAt({ days, hours, ...event }, nowMs) {
  // 17:00 UTC (20:00 in Istanbul) on the given day.
  const day = new Date(nowMs + days * DAY);
  const start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 17);
  const past = days < 0;
  return {
    ...event,
    starts_at: iso(start),
    ends_at: iso(start + hours * 3_600_000),
    status: past ? "finished" : "minted",
  };
}

/**
 * Events plus tickets held by `holderPubkey`, dated around `nowMs`: one past
 * event attended, one past event missed, one upcoming.
 */
export function demoWalletData(holderPubkey, nowMs = Date.now()) {
  const events = DEMO_EVENTS.map((event) => eventAt(event, nowMs));
  const ticket = (event, vout, extra) => ({
    id: `${event.mint_txid}:${vout}`,
    event_id: event.id,
    outpoint: `${"e" + vout}`.padEnd(64, "0") + ":0",
    status: "assigned",
    holder_pubkey: holderPubkey,
    transfer_count: 0,
    lock_height: 230_000 + vout,
    checked_in_at: null,
    ...extra,
  });
  const [winter, jazz, spring] = events;
  return {
    events,
    tickets: [
      // Checked in 18 minutes before the doors' start time.
      ticket(winter, 12, { status: "used", checked_in_at: iso(Date.parse(winter.starts_at) - 18 * 60_000) }),
      ticket(jazz, 3, { transfer_count: 1 }), // bought second-hand, never used
      ticket(spring, 41, {}),
    ],
  };
}

/** A mock API that answers with the demo data for any holder key. */
export function createDemoWalletApi({ now = Date.now } = {}) {
  const apis = new Map();
  const forKey = (key) => {
    if (!apis.has(key)) apis.set(key, createMockWalletApi(demoWalletData(key, now())));
    return apis.get(key);
  };
  const any = () => apis.values().next().value ?? forKey("02" + "00".repeat(32));
  return {
    listTickets: (key) => forKey(key).listTickets(key),
    getEvent: (id) => any().getEvent(id),
    requestTransfer: (id, body) => any().requestTransfer(id, body),
  };
}
