// GATE-12: end-to-end gate check-in with the real API, the gate scanner and the wallet.
//
//   npm run e2e -w apps/gate-scanner
//
// Starts services/api (uvicorn, in-memory store, mock chain, TEST-ONLY device tokens),
// the gate scanner (Vite, :5174) and the wallet (Vite, :5175), both proxying /api to
// the API, and drives them in the locally installed Google Chrome (no browser download).
import { defineConfig } from "@playwright/test";
import { API_PORT, CHALLENGE_S, TOKEN_ENTRIES } from "./e2eTokens.mjs";

const ROOT = new URL("../../..", import.meta.url).pathname;
const API = `http://127.0.0.1:${API_PORT}`;
const REPORT_DIR = `${ROOT}test-results/gate-e2e`;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  // GATE-14: in CI the run also leaves a JUnit file (read by report.mjs for the job
  // summary) and an HTML report with traces of failed tests, uploaded as an artifact.
  reporter: process.env.CI
    ? [
        ["list"],
        ["junit", { outputFile: `${REPORT_DIR}/junit.xml` }],
        ["html", { outputFolder: `${REPORT_DIR}/html`, open: "never" }],
      ]
    : [["list"]],
  outputDir: `${REPORT_DIR}/artifacts`,
  use: {
    trace: process.env.CI ? "retain-on-failure" : "off",
    channel: "chrome",
    headless: true,
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  webServer: [
    {
      command: `uv run --project ${ROOT} uvicorn campus_tickets_api.app:app --host 127.0.0.1 --port ${API_PORT}`,
      url: `${API}/events`,
      cwd: ROOT,
      env: { CAMPUS_TICKETS_API_TOKENS: TOKEN_ENTRIES, CAMPUS_TICKETS_GATE_CHALLENGE_S: String(CHALLENGE_S) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "npx vite --strictPort",
      url: "http://127.0.0.1:5174",
      cwd: `${ROOT}apps/gate-scanner`,
      env: { CAMPUS_TICKETS_API: API },
      reuseExistingServer: false,
    },
    {
      command: "npx vite --strictPort",
      url: "http://127.0.0.1:5175",
      cwd: `${ROOT}apps/wallet`,
      env: { CAMPUS_TICKETS_API: API },
      reuseExistingServer: false,
    },
  ],
});
