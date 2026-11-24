// GATE-03: the check-in on different devices. The gate scanner and the wallet run
// with each device's screen, pixel ratio, touch and user agent, and the gate's
// camera delivers that device's frame size (portrait phones, a landscape
// tablet) with the wallet's QR held at a realistic distance: 60% of the
// shorter side, not filling the frame. Same real API and apps as checkin.spec.
import { devices, expect, test } from "@playwright/test";
import { fakeCameraScript, hideQr, showQr } from "./fakeCamera.mjs";
import { API, openGate, openWallet, seedTicket, walletAnswers } from "./gateFlow.mjs";

/** A Playwright device descriptor without its browser choice (we run Chrome for all). */
function emulate(name) {
  const descriptor = { ...devices[name] };
  delete descriptor.defaultBrowserType;
  return descriptor;
}

const DEVICES = [
  ["Pixel 7", emulate("Pixel 7"), { width: 720, height: 1280 }],
  ["iPhone 13", emulate("iPhone 13"), { width: 1080, height: 1920 }],
  ["Galaxy Tab S4 landscape", emulate("Galaxy Tab S4 landscape"), { width: 1920, height: 1080 }],
];

for (const [name, descriptor, camera] of DEVICES) {
  test.describe(name, () => {
    test.use(descriptor);

    test.beforeEach(async ({ context }) => {
      await context.addInitScript(fakeCameraScript, { ...camera, fraction: 0.6 });
    });

    test(`${name}: a valid ticket gets in, and the gate fits the screen`, async ({ context, request }) => {
      const { event, ticket } = await seedTicket(request);
      const gate = await openGate(context, event.id);
      const wallet = await openWallet(context);

      // The gate page fits the device: nothing wider than the screen, buttons big enough to tap.
      const layout = await gate.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        smallButtons: [...document.querySelectorAll("button")]
          .filter((b) => b.offsetParent !== null)
          .filter((b) => b.getBoundingClientRect().height < 44)
          .map((b) => b.textContent),
      }));
      expect(layout.overflow).toBeLessThanOrEqual(0);
      expect(layout.smallButtons).toEqual([]);

      const started = Date.now();
      await showQr(await walletAnswers(gate, wallet), gate);
      await expect(gate.getByText("Giriş onaylandı.")).toBeVisible();
      const seconds = (Date.now() - started) / 1000;
      test.info().annotations.push({ type: "scan-to-verdict", description: `${seconds.toFixed(2)} s on ${name}` });
      await hideQr(gate);

      const used = await (await request.get(`${API}/tickets/${ticket.id}`)).json();
      expect(used.status).toBe("used");
    });
  });
}
