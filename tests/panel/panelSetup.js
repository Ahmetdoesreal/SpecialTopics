// Shared setup for the PANEL-03 tests: a mock API with a draft event and a
// minted event whose tickets are partly assigned, and an axe run over the page.
import axe from "axe-core";
import { createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";

export const KEY = "02" + "11".repeat(32);

const EVENT = {
  venue: "Kampüs Amfi",
  starts_at: "2027-05-14T18:00:00+03:00",
  ends_at: "2027-05-14T23:00:00+03:00",
  price: 25000,
  currency: "TRY",
  resale_cap: 25000,
};

/** A mock API with "Bahar Şenliği 2027 Açık Hava Konseri" minted (4 tickets, 2 assigned) and a draft. */
export async function seededApi() {
  const api = createMockApi({ mintStepMs: 1 });
  const minted = await api.createEvent({ ...EVENT, name: "Bahar Şenliği 2027 Açık Hava Konseri", capacity: 4 });
  await api.createEvent({ ...EVENT, name: "Caz Gecesi", capacity: 10 });
  await api.mintEvent(minted.id);
  for (let i = 0; i < 50 && (await api.getEvent(minted.id)).status !== "minted"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const tickets = await api.listTickets({ event_id: minted.id });
  await api.assignTicket(tickets[0].id, KEY);
  await api.assignTicket(tickets[1].id, "03" + "22".repeat(32));
  return { api, minted, tickets };
}

/** Panel props that keep pollers quiet and the camera off. */
export const QUIET = {
  pollMs: 1e9,
  detailPollMs: 1e9,
  transferPollMs: 1e9,
  storage: null,
  cameraProps: { getUserMedia: null },
  explorer: "https://mempool.space/signet/tx/",
};

/**
 * axe-core over the whole document: WCAG 2.0–2.2 A/AA and best practices.
 * Colour contrast needs real rendering (jsdom has no layout); the theme's
 * contrast is checked in packages/ui (MODEL-13).
 */
export async function axeViolations(root = document.body) {
  const result = await axe.run(root, {
    runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    rules: { "color-contrast": { enabled: false } },
  });
  return result.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.help}\n  ${v.nodes.map((n) => n.html.slice(0, 160)).join("\n  ")}`,
  );
}
