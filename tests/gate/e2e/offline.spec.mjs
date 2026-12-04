// GATE-14: offline scenarios end to end. Real services/api (mock chain), gate
// scanner and wallet; the network between a gate and the API is cut and restored
// with Playwright routes, the camera is fakeCamera.mjs.
//
// - A gate cut off from the API lets the holder in from its downloaded list and
//   sends the entry to /gate/sync when the network is back.
// - Two gates let the same ticket in offline; whichever syncs first, the earlier
//   entry is the ticket's check-in, and the gate that was first is told so.
// - The answer to a sync is lost on the way back: the gate retries and the entry
//   is still counted once.
import { expect, test } from "@playwright/test";
import { SOUTH_GATE_ID, SOUTH_GATE_TOKEN } from "./e2eTokens.mjs";
import { fakeCameraScript, hideQr, showQr } from "./fakeCamera.mjs";
import { API, openGate, openWallet, seedTicket, walletAnswers } from "./gateFlow.mjs";

const TIME = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

test.beforeEach(async ({ context }) => {
  await context.addInitScript(fakeCameraScript);
});

/** Download the ticket list while online, so the gate can work without the API. */
async function downloadList(gate) {
  await gate.getByRole("button", { name: "Bilet listesini indir" }).click();
  await expect(gate.getByRole("button", { name: "Listeyi yenile" })).toBeVisible();
}

/** Every request from this gate page to the API fails as if the cable were pulled. */
async function cutNetwork(gate) {
  await gate.route("**/api/**", (route) => route.abort("internetdisconnected"));
  await gate.getByRole("button", { name: "Yeni QR" }).click();
  await expect(gate.getByText("Çevrimdışı mod.")).toBeVisible();
}

async function restoreNetwork(gate) {
  await gate.unrouteAll({ behavior: "ignoreErrors" });
  await gate.getByRole("button", { name: "Yeni QR" }).click();
  await expect(gate.getByText("Çevrimdışı mod.")).toBeHidden();
}

/** The wallet's answer to `gate`'s current challenge, when it already showed one before. */
async function walletAnswersAgain(gate, wallet) {
  await wallet.getByRole("button", { name: "Yeniden okut" }).click();
  await showQr(gate.getByLabel("Kapı QR kodu: cüzdanla okutun"), wallet);
  const answer = wallet.getByLabel("Giriş yanıtı QR kodu");
  await expect(answer).toBeVisible();
  await hideQr(wallet);
  return answer;
}

/** The wallet answers the gate's (local) challenge; the gate lets the holder in offline. */
async function letInOffline(gate, wallet, { again = false } = {}) {
  await showQr(await (again ? walletAnswersAgain : walletAnswers)(gate, wallet), gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
  await expect(gate.getByText(/Çevrimdışı doğrulandı/)).toBeVisible();
  const at = Date.now();
  await hideQr(gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeHidden({ timeout: 10_000 });
  return at;
}

const syncFact = (gate, name) => gate.getByText(name, { exact: true }).locator("xpath=following-sibling::dd[1]");

async function ticketState(request, id) {
  return (await request.get(`${API}/tickets/${id}`)).json();
}

test("a gate cut off from the API lets the holder in from its list and syncs the entry later", async ({
  context,
  request,
}) => {
  const { event, ticket } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  await downloadList(gate);
  const wallet = await openWallet(context);

  await cutNetwork(gate);
  const at = await letInOffline(gate, wallet);
  await expect(syncFact(gate, "Bekleyen")).toHaveText("1");
  // The API has not heard of it yet.
  expect((await ticketState(request, ticket.id)).checked_in_at).toBeNull();

  await restoreNetwork(gate);
  await expect(syncFact(gate, "Gönderilen")).toHaveText("1");
  await expect(syncFact(gate, "Bekleyen")).toHaveText("0");
  await expect(gate.getByRole("list", { name: "Çakışan girişler" })).toHaveCount(0);

  const synced = await ticketState(request, ticket.id);
  expect(synced.status).toBe("used");
  // The check-in keeps the time the gate let the holder in, not the time of the sync.
  expect(Math.abs(Date.parse(synced.checked_in_at) - at)).toBeLessThan(5_000);
});

test("two gates let the same ticket in offline: the earlier entry wins whichever syncs first", async ({
  browser,
  context,
  request,
}) => {
  const { event, ticket } = await seedTicket(request);
  const north = await openGate(context, event.id);
  // Another device: its own browser storage, its own gate token.
  const southDevice = await browser.newContext();
  await southDevice.addInitScript(fakeCameraScript);
  const south = await openGate(southDevice, event.id, { gateId: SOUTH_GATE_ID, token: SOUTH_GATE_TOKEN });
  await downloadList(north);
  await downloadList(south);
  const wallet = await openWallet(context);
  await cutNetwork(north);
  await cutNetwork(south);

  const northAt = await letInOffline(north, wallet);
  await north.waitForTimeout(1_500); // entries are kept to the second
  const southAt = await letInOffline(south, wallet, { again: true });
  expect(southAt).toBeGreaterThan(northAt);

  // The later gate syncs first: its entry is the check-in for now.
  await restoreNetwork(south);
  await expect(syncFact(south, "Gönderilen")).toHaveText("1");
  expect((await ticketState(request, ticket.id)).checked_in_at).toBeTruthy();

  // The earlier gate syncs second and replaces it; the north gate is told which entry it replaced.
  await restoreNetwork(north);
  await expect(syncFact(north, "Gönderilen")).toHaveText("1");
  const conflict = north.getByRole("list", { name: "Çakışan girişler" }).getByRole("listitem");
  await expect(conflict).toHaveAttribute("data-conflict", "superseded");
  await expect(conflict).toContainText(`İlk giriş sayıldı: ${SOUTH_GATE_ID} kapısındaki`);
  const checkedIn = Date.parse((await ticketState(request, ticket.id)).checked_in_at);
  expect(Math.abs(checkedIn - northAt)).toBeLessThan(2_000);
  // The replaced entry's time is shown to the second; compare it as a time, so a minute boundary
  // between the click and the reading does not matter.
  const shown = (await conflict.textContent()).match(/kapısındaki (\d{2}):(\d{2}):(\d{2})/);
  expect(shown).toBeTruthy();
  const [h, m, sec] = TIME.format(new Date(southAt)).split(":").map(Number);
  const diff = (Number(shown[1]) - h) * 3600 + (Number(shown[2]) - m) * 60 + (Number(shown[3]) - sec);
  expect(Math.abs(((diff + 43_200) % 86_400) - 43_200)).toBeLessThanOrEqual(2);
  await southDevice.close();
});

test("a lost answer to a sync is retried and the entry is still counted once", async ({ context, request }) => {
  const { event, ticket } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  await downloadList(gate);
  const wallet = await openWallet(context);
  await cutNetwork(gate);
  await letInOffline(gate, wallet);

  // Back online, but the first sync's answer never arrives: the API records it,
  // the connection drops on the way back.
  const syncs = [];
  await gate.unrouteAll({ behavior: "ignoreErrors" });
  await gate.route("**/api/gate/sync", async (route) => {
    const response = await route.fetch();
    syncs.push((await response.json()).results.map((r) => r.result));
    if (syncs.length === 1) await route.abort("connectionreset");
    else await route.fulfill({ response });
  });
  await gate.getByRole("button", { name: "Yeni QR" }).click();
  await expect(gate.getByText("Girişler gönderilemedi.")).toBeVisible();
  await expect(gate.getByText(/Yeniden deneme: \d+ sn sonra\./)).toBeVisible();
  expect((await ticketState(request, ticket.id)).status).toBe("used"); // the API already has it

  // The retry gets "already_synced" and learns the entry is the ticket's first.
  await expect(syncFact(gate, "Gönderilen")).toHaveText("1", { timeout: 15_000 });
  expect(syncs).toEqual([["accepted"], ["already_synced"]]);
  await expect(gate.getByText("Girişler gönderilemedi.")).toBeHidden();
  await expect(gate.getByRole("list", { name: "Çakışan girişler" })).toHaveCount(0);
});
