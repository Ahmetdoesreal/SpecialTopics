// MODEL-13: visual regression and in-browser accessibility of packages/ui.
//
//   npm run visual -w @campus-tickets/ui                 # compare with the baselines
//   npm run visual -w @campus-tickets/ui -- --update-snapshots   # after a deliberate change
//
// Serves the component gallery (packages/ui/gallery, Vite :5179) and screenshots
// each section in the locally installed Google Chrome (no browser download).
// Baselines are per platform: fonts are drawn differently on another OS.
import { defineConfig } from "@playwright/test";

const ROOT = new URL("../../..", import.meta.url).pathname;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}-{platform}{ext}",
  timeout: 30_000,
  workers: 1,
  reporter: [["list"]],
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: "disabled", caret: "hide" },
  },
  use: {
    channel: "chrome",
    headless: true,
    baseURL: "http://127.0.0.1:5179",
    colorScheme: "dark",
    deviceScaleFactor: 1,
  },
  webServer: {
    command: "npx vite --config gallery/vite.config.mjs --strictPort",
    url: "http://127.0.0.1:5179",
    cwd: `${ROOT}packages/ui`,
    reuseExistingServer: false,
  },
});
