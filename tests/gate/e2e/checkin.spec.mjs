// GATE-12: a valid ticket gets in once; a copied response QR and a second answer
// for the same ticket are refused. Real services/api (mock chain), real gate
// scanner and wallet; the only stand-in is the camera (fakeCamera.mjs).
import { expect, test } from "@playwright/test";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { API_PORT, GATE_ID, GATE_TOKEN, ORGANIZER_TOKEN } from "./e2eTokens.mjs";
import { fakeCameraScript, hideQr, showQr } from "./fakeCamera.mjs";

const API = `http://127.0.0.1:${API_PORT}`;
const GATE = "http://127.0.0.1:5174";
const WALLET = "http://127.0.0.1:5175";
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const HOLDER = Buffer.from(
  HDKey.fromMasterSeed(mnemonicToSeedSync(PHRASE)).derive("m/84'/1'/0'/0/0").publicKey,
).toString("hex");
const organizer = { Authorization: `Bearer ${ORGANIZER_TOKEN}` };

/** An event with minted tickets; the first one assigned to the wallet's key. */
async function seedTicket(request) {
  const start = new Date(Date.now() + 3_600_000);
  const end = new Date(start.getTime() + 4 * 3_600_000);
  const created = await request.post(`${API}/events`, {
    headers: organizer,
    data: {
      name: `Kapı denemesi ${Date.now()}`,
      venue: "Kampüs Amfi",
      starts_at: start.toISOString().replace(/\.\d{3}Z$/, "Z"),
      ends_at: end.toISOString().replace(/\.\d{3}Z$/, "Z"),
      capacity: 3,
      price: 10000,
      currency: "TRY",
      resale_cap: 10000,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const event = await created.json();
  const key = { ...organizer, "Idempotency-Key": `e2e-${event.id}` };
  await expect
    .poll(async () => (await (await request.post(`${API}/events/${event.id}/mint`, { headers: key })).json()).status)
    .toBe("confirmed");
  const tickets = await (await request.get(`${API}/tickets?event_id=${event.id}`)).json();
  const assigned = await request.post(`${API}/tickets/${tickets[0].id}/assign`, {
    headers: organizer,
    data: { holder_pubkey: HOLDER },
  });
  expect(assigned.status(), await assigned.text()).toBe(200);
  return { event, ticket: await assigned.json() };
}

async function openGate(context, eventId) {
  const gate = await context.newPage();
  await gate.goto(GATE);
  await gate.getByLabel("Etkinlik kimliği").fill(eventId);
  await gate.getByLabel("Kapı adı").fill(GATE_ID);
  await gate.getByLabel("Kapı anahtarı").fill(GATE_TOKEN);
  await gate.getByRole("button", { name: "Kaydet" }).click();
  await expect(gate.getByLabel("Kapı QR kodu: cüzdanla okutun")).toBeVisible();
  await gate.getByRole("button", { name: "Kamerayı aç" }).click();
  await expect(gate.getByLabel("Bilet tarayıcı kamera görüntüsü")).toBeVisible();
  return gate;
}

async function openWallet(context) {
  const wallet = await context.newPage();
  await wallet.goto(WALLET);
  await wallet.getByRole("button", { name: "Kelimelerle geri yükle" }).click();
  await wallet.getByLabel("Kurtarma kelimeleri").fill(PHRASE);
  await wallet.getByRole("button", { name: "Geri yükle" }).click();
  await expect(wallet.getByText(HOLDER.slice(0, 10)).first()).toBeVisible();
  return wallet;
}

/** The wallet reads the gate's current challenge and shows its signed answer. */
async function walletAnswers(gate, wallet) {
  await wallet.getByRole("button", { name: "Kapıda göster" }).click();
  await showQr(gate.getByLabel("Kapı QR kodu: cüzdanla okutun"), wallet);
  const answer = wallet.getByLabel("Giriş yanıtı QR kodu");
  await expect(answer).toBeVisible();
  await hideQr(wallet); // the next scan must see the gate's next QR, not this one
  return answer;
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(fakeCameraScript);
});

test("a valid ticket is let in once, a copy of its answer is refused", async ({ context, request }) => {
  const { event, ticket } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  const wallet = await openWallet(context);

  const answer = await walletAnswers(gate, wallet);
  const copy = await answer.screenshot(); // what someone photographing the phone would have

  await showQr(answer, gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
  await expect(gate.getByText(`Bilet ${ticket.id.slice(0, 12)}…`, { exact: false })).toBeVisible();
  await hideQr(gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeHidden({ timeout: 10_000 });

  const used = await (await request.get(`${API}/tickets/${ticket.id}`)).json();
  expect(used.status).toBe("used");
  expect(used.checked_in_at).toBeTruthy();

  // The copied QR (same nonce, same signature) at the gate again.
  await gate.evaluate(
    (url) => window.__showToCamera(url),
    `data:image/png;base64,${copy.toString("base64")}`,
  );
  // The gate already shows a new challenge, so the copy is refused before it
  // reaches the server (its nonce was consumed by the first entry anyway).
  await expect(gate.getByText("Okunamadı.")).toBeVisible();
  await expect(gate.getByText("Yanıt eski bir QR için. Ekrandaki güncel QR'ı okutun.")).toBeVisible();
  await expect(gate.getByText("Giriş onaylandı.")).toBeHidden();
});

test("a fresh answer for a ticket already inside is refused with its first entry time", async ({
  context,
  request,
}) => {
  const { event } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  const wallet = await openWallet(context);

  await showQr(await walletAnswers(gate, wallet), gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
  await hideQr(gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeHidden({ timeout: 10_000 });

  // Same holder, the gate's next challenge, a new valid signature: already used.
  await wallet.getByRole("button", { name: "Yeniden okut" }).click();
  await showQr(gate.getByLabel("Kapı QR kodu: cüzdanla okutun"), wallet);
  const second = wallet.getByLabel("Giriş yanıtı QR kodu");
  await expect(second).toBeVisible();
  await hideQr(wallet);
  await showQr(second, gate);
  await expect(gate.getByText("Giriş reddedildi.")).toBeVisible();
  await expect(gate.getByText(/Bu bilet daha önce kullanıldı\. İlk giriş: \d{2}:\d{2}\./)).toBeVisible();
});
