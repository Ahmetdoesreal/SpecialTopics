// GATE-12: a valid ticket gets in once; a copied response QR and a second answer
// for the same ticket are refused. Real services/api (mock chain), real gate
// scanner and wallet; the only stand-in is the camera (fakeCamera.mjs).
import { expect, test } from "@playwright/test";
import { fakeCameraScript, hideQr, showQr } from "./fakeCamera.mjs";
import { API, openGate, openWallet, seedTicket, walletAnswers } from "./gateFlow.mjs";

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
  // The gate already shows a new challenge and remembers that this nonce let someone
  // in (GATE-13): the copy is refused as a reused answer before it reaches the server.
  const verdict = gate.getByRole("alert");
  await expect(verdict.getByText("Giriş reddedildi.")).toBeVisible();
  await expect(verdict.getByText("Bu yanıt zaten kullanıldı. Yeni QR'ı okutun.")).toBeVisible();
  // It counts as a refused entry in the gate's list (GATE-11).
  await expect(gate.getByLabel("Son girişler").getByText("Bu yanıt zaten kullanıldı.", { exact: false })).toBeVisible();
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
