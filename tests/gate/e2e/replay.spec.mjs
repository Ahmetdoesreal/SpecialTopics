// GATE-13: a used ticket, a repeated nonce and an expired challenge, end to end.
// The gate refuses what it can on its own; the API refuses the same answers when
// they are sent to it directly, so a modified gate cannot let them through either.
import { expect, test } from "@playwright/test";
import { CHALLENGE_S } from "./e2eTokens.mjs";
import { fakeCameraScript, hideQr, showQr } from "./fakeCamera.mjs";
import { API, gateAuth, openGate, openWallet, seedTicket, walletAnswers } from "./gateFlow.mjs";

test.beforeEach(async ({ context }) => {
  await context.addInitScript(fakeCameraScript);
});

/** The signed answer the wallet is showing, as JSON. */
async function answerPayload(wallet) {
  return JSON.parse(await wallet.locator("[data-payload]").getAttribute("data-payload"));
}

test("an answer shown after its QR expired is refused and the ticket stays unused", async ({
  context,
  request,
}) => {
  const { event, ticket } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  const wallet = await openWallet(context);

  const answer = await walletAnswers(gate, wallet);
  const signed = await answerPayload(wallet);
  const photo = await answer.screenshot(); // taken in time, shown too late
  const left = signed.expires_at - Math.floor(Date.now() / 1000);
  expect(left).toBeLessThanOrEqual(CHALLENGE_S);
  await wallet.waitForTimeout((left + 2) * 1000);
  await expect(wallet.getByText("Kapı QR'ının süresi doldu.")).toBeVisible(); // the wallet hides it

  await gate.evaluate((url) => window.__showToCamera(url), `data:image/png;base64,${photo.toString("base64")}`);
  await expect(gate.getByText("Okunamadı.")).toBeVisible();
  await expect(gate.getByText("Süre doldu. Ekrandaki yeni QR'ı okutun.")).toBeVisible();
  await hideQr(gate);

  // Sent straight to the API it is refused as well, and burns nothing.
  const direct = await request.post(`${API}/gate/verify`, { headers: gateAuth, data: signed });
  expect(direct.status()).toBe(200);
  expect(await direct.json()).toMatchObject({ result: "rejected", reason: "challenge_expired" });
  const unused = await (await request.get(`${API}/tickets/${ticket.id}`)).json();
  expect(unused.status).toBe("assigned");

  // A fresh answer still gets in.
  await expect(gate.getByText("Okunamadı.")).toBeHidden({ timeout: 10_000 });
  await wallet.getByRole("button", { name: "Yeniden okut" }).click();
  await showQr(gate.getByLabel("Kapı QR kodu: cüzdanla okutun"), wallet);
  const fresh = wallet.getByLabel("Giriş yanıtı QR kodu");
  await expect(fresh).toBeVisible();
  await hideQr(wallet);
  await showQr(fresh, gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
});

test("the API refuses a repeated nonce, and a used ticket on a fresh nonce", async ({ context, request }) => {
  const { event, ticket } = await seedTicket(request);
  const gate = await openGate(context, event.id);
  const wallet = await openWallet(context);

  const answer = await walletAnswers(gate, wallet);
  const signed = await answerPayload(wallet);
  await showQr(answer, gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
  await hideQr(gate);

  // The same answer again, past the gate: the nonce was burned by the first entry.
  const replay = await request.post(`${API}/gate/verify`, { headers: gateAuth, data: signed });
  expect(await replay.json()).toMatchObject({ result: "rejected", reason: "nonce_reused" });

  // A new challenge for the same gate and a valid signature for it would only be
  // refused because the ticket is used; the wallet signs it as at the gate.
  await expect(gate.getByText("Giriş onaylandı.")).toBeHidden({ timeout: 10_000 });
  await wallet.getByRole("button", { name: "Yeniden okut" }).click();
  await showQr(gate.getByLabel("Kapı QR kodu: cüzdanla okutun"), wallet);
  await expect(wallet.getByLabel("Giriş yanıtı QR kodu")).toBeVisible();
  await hideQr(wallet);
  const second = await answerPayload(wallet);
  expect(second.nonce).not.toBe(signed.nonce);
  const used = await request.post(`${API}/gate/verify`, { headers: gateAuth, data: second });
  const verdict = await used.json();
  expect(verdict).toMatchObject({ result: "rejected", reason: "already_used", ticket_id: ticket.id });
  expect(verdict.first_checkin_at).toBeTruthy();

  // That nonce is burned too: the gate, scanning the same answer now, is told so.
  const again = await request.post(`${API}/gate/verify`, { headers: gateAuth, data: second });
  expect(await again.json()).toMatchObject({ result: "rejected", reason: "nonce_reused" });
});
