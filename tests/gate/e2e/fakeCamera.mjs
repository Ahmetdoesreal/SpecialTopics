// A camera for headless Chrome: getUserMedia returns a canvas stream, and the test
// paints onto it whatever QR the other app shows (a real screenshot of its QR),
// so both apps decode real frames with their real scanners.
//
// `width` x `height` is the camera's frame size (a phone's rear camera in portrait
// is 720x1280 or 1080x1920, GATE-03); with `fraction` the QR fills that share of
// the shorter side, as at a realistic distance, instead of the whole frame.
export function fakeCameraScript({ width = 640, height = 480, fraction = null } = {}) {
  const W = width;
  const H = height;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  let image = null;
  const paint = () => {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    if (image) {
      const scale = fraction
        ? (Math.min(W, H) * fraction) / Math.max(image.width, image.height)
        : Math.min((W - 80) / image.width, (H - 80) / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      ctx.drawImage(image, (W - w) / 2, (H - h) / 2, w, h);
    }
  };
  setInterval(paint, 50); // keep frames coming even when nothing changes
  window.__showToCamera = async (dataUrl) => {
    if (!dataUrl) {
      image = null;
      return;
    }
    const next = new Image();
    next.src = dataUrl;
    await next.decode();
    image = next;
  };
  const mediaDevices = {
    getUserMedia: async () => canvas.captureStream(20),
    enumerateDevices: async () => [{ kind: "videoinput", deviceId: "e2e", label: "e2e", groupId: "e2e" }],
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, "mediaDevices", { get: () => mediaDevices, configurable: true });
}

/** Screenshot `locator` (a QR) and show it to `page`'s camera. */
export async function showQr(locator, page) {
  const png = await locator.screenshot();
  await page.evaluate((url) => window.__showToCamera(url), `data:image/png;base64,${png.toString("base64")}`);
}

export async function hideQr(page) {
  await page.evaluate(() => window.__showToCamera(null));
}
