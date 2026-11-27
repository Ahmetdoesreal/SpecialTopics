// GATE-06: a check-in is on the gate screen within 2 s of the frame that showed the
// answer. Real API (mock chain), gate and wallet; the gate's own timing (`?timing`)
// splits the time into phases, and the run's report is attached to the test.
import { expect, test } from "@playwright/test";
import { fakeCameraScript, showQr } from "./fakeCamera.mjs";
import { openGate, openWallet, seedTicket, walletAnswers } from "./gateFlow.mjs";

const TARGET_MS = 2000;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(fakeCameraScript);
});

test("a check-in takes less than 2 s from the camera frame to the result", async ({ context, request }, info) => {
  const { event } = await seedTicket(request);
  const gate = await openGate(context, event.id, { query: "?timing" });
  const wallet = await openWallet(context);

  const answer = await walletAnswers(gate, wallet);
  // The wallet shows the compact answer (contract section 7): a 57-module code.
  expect(await wallet.locator("[data-qr]").getAttribute("data-qr")).toMatch(/^CTG1:[0-9A-Z $%*+\-./:]{302}$/);

  const shownAt = Date.now();
  await showQr(answer, gate);
  await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
  const wallClockMs = Date.now() - shownAt; // includes the fake camera's first frame

  await expect.poll(() => gate.evaluate(() => window.campusGateTiming?.records().length ?? 0)).toBe(1);
  const report = await gate.evaluate(() => window.campusGateTiming.export());
  await info.attach("gate-timing.json", {
    body: JSON.stringify({ ...report, wall_clock_ms: wallClockMs }, null, 2),
    contentType: "application/json",
  });
  const [checkin] = report.checkins;
  expect(checkin.outcome).toBe("accepted");
  for (const phase of ["read", "check", "verify", "render", "total"]) {
    expect(checkin[`${phase}_ms`], phase).not.toBeNull();
  }
  expect(checkin.total_ms).toBeLessThan(TARGET_MS);
  expect(wallClockMs).toBeLessThan(TARGET_MS + 1000); // plus up to one fake-camera frame interval and polling

  // The card shows it to the operator.
  const card = gate.getByRole("table", { name: "Aşama süreleri" });
  await expect(card).toBeVisible();
  await expect(gate.getByText(/1 girişin 1 tanesi 2 sn içinde/)).toBeVisible();
});
