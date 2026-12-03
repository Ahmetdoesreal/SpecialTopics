// TEST-ONLY device tokens for the GATE-12 end-to-end run. The API stores only their
// sha256 (API-13); these values exist nowhere else.
import { createHash } from "node:crypto";

export const API_PORT = 8765;
// Gate challenge lifetime of the e2e API (CAMPUS_TICKETS_GATE_CHALLENGE_S), short so
// the expiry scenario (GATE-13) does not wait a whole minute.
export const CHALLENGE_S = 20;
export const GATE_ID = "e2e-north";
export const GATE_TOKEN = "e2e-gate-token-not-a-secret";
// A second gate for the offline conflict scenario (GATE-14).
export const SOUTH_GATE_ID = "e2e-south";
export const SOUTH_GATE_TOKEN = "e2e-south-gate-token-not-a-secret";
export const ORGANIZER_TOKEN = "e2e-organizer-token-not-a-secret";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
export const TOKEN_ENTRIES = [
  `organizer:e2e-panel:${sha256(ORGANIZER_TOKEN)}`,
  `gate:${GATE_ID}:${sha256(GATE_TOKEN)}`,
  `gate:${SOUTH_GATE_ID}:${sha256(SOUTH_GATE_TOKEN)}`,
].join(",");
