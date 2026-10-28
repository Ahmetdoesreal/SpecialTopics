// Contract-shaped demo data for past events (WALLET-13, v1). The wallet shows it
// when opened with ?demo, for whatever key the wallet holds. Txids are made-up
// hex; nothing here exists on chain.
import { createMockWalletApi } from "../api/mockWalletApi.js";

const DEMO_EVENTS = [
  {
    id: "kis-konseri-2027",
    name: "Kış Konseri",
    venue: "Kültür Merkezi",
    starts_at: "2027-01-20T17:00:00Z",
    ends_at: "2027-01-20T20:00:00Z",
    capacity: 120,
    price: 15000,
    currency: "TRY",
    resale_cap: 15000,
    status: "finished",
    max_transfers: 3,
    mint_txid: "d1".repeat(32),
  },
  {
    id: "caz-gecesi-2027",
    name: "Caz Gecesi",
    venue: "Mavi Salon",
    starts_at: "2027-03-28T17:30:00Z",
    ends_at: "2027-03-28T21:00:00Z",
    capacity: 80,
    price: 10000,
    currency: "TRY",
    resale_cap: 8000,
    status: "finished",
    max_transfers: 3,
    mint_txid: "d2".repeat(32),
  },
  {
    id: "bahar-senligi-2027",
    name: "Bahar Şenliği",
    venue: "Kampüs Amfi",
    starts_at: "2027-05-14T15:00:00Z",
    ends_at: "2027-05-14T20:00:00Z",
    capacity: 300,
    price: 25000,
    currency: "TRY",
    resale_cap: 20000,
    status: "minted",
    max_transfers: 3,
    mint_txid: "d3".repeat(32),
  },
];

/** Events plus tickets held by `holderPubkey`: one attended, one missed, one upcoming. */
export function demoWalletData(holderPubkey) {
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
  const [winter, jazz, spring] = DEMO_EVENTS;
  return {
    events: DEMO_EVENTS.map((event) => ({ ...event })),
    tickets: [
      ticket(winter, 12, { status: "used", checked_in_at: "2027-01-20T16:42:00Z" }),
      ticket(jazz, 3, { transfer_count: 1 }), // bought second-hand, never used
      ticket(spring, 41, {}),
    ],
  };
}

/** A mock API that answers with the demo data for any holder key. */
export function createDemoWalletApi() {
  const apis = new Map();
  const forKey = (key) => {
    if (!apis.has(key)) apis.set(key, createMockWalletApi(demoWalletData(key)));
    return apis.get(key);
  };
  const any = () => apis.values().next().value ?? forKey("02" + "00".repeat(32));
  return {
    listTickets: (key) => forKey(key).listTickets(key),
    getEvent: (id) => any().getEvent(id),
    requestTransfer: (id, body) => any().requestTransfer(id, body),
  };
}
