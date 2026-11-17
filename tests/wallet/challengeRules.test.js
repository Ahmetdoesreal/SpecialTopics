// WALLET-08: version field, the 120 s window and challenge expiry (gate message v1, wallet side).
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  ChallengeError,
  MAX_CHALLENGE_SECONDS,
  MESSAGE_VERSION,
  checkChallenge,
  parseChallenge,
  readChallenge,
  secondsLeft,
  signWithWallet,
} from "../../apps/wallet/src/gate/gateMessage.js";
import { openWalletStore } from "../../apps/wallet/src/keys/storage.js";
import { createWallet } from "../../apps/wallet/src/keys/wallet.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => JSON.parse(readFileSync(resolve(here, "../../contracts", rel), "utf8"));
const vectors = read("test-vectors/gate-v1.json");
const challengeSchema = read("schemas/gate-challenge.schema.json");
const CHALLENGE = vectors.valid[0].challenge;
const TICKET = {
  id: vectors.valid[0].response.ticket_id,
  outpoint: vectors.valid[0].response.outpoint,
};
const T0 = CHALLENGE.issued_at;
const PHRASE =
  "legal winner thank year wave sausage worth useful legal winner thank yellow";

describe("contract constants", () => {
  it("match gate-message-v1 and its schema", () => {
    expect(MESSAGE_VERSION).toBe(challengeSchema.properties.v.const);
    expect(MAX_CHALLENGE_SECONDS).toBe(120);
    expect(readFileSync(resolve(here, "../../contracts/gate-message-v1.md"), "utf8")).toMatch(
      /en fazla \*\*120 saniyedir\*\*/,
    );
  });
});

describe("checkChallenge", () => {
  it.each([
    ["inside the window", CHALLENGE, T0 + 10, { ok: true }],
    ["at the last second", CHALLENGE, CHALLENGE.expires_at, { ok: true }],
    ["one second late", CHALLENGE, CHALLENGE.expires_at + 1, { ok: false, reason: "challenge_expired" }],
    ["a newer version", { ...CHALLENGE, v: 2 }, T0, { ok: false, reason: "unsupported_version" }],
    ["version 0", { ...CHALLENGE, v: 0 }, T0, { ok: false, reason: "unsupported_version" }],
    ["exactly 120 s", { ...CHALLENGE, expires_at: T0 + 120 }, T0, { ok: true }],
    ["121 s", { ...CHALLENGE, expires_at: T0 + 121 }, T0, { ok: false, reason: "invalid_window" }],
    ["a zero window", { ...CHALLENGE, expires_at: T0 }, T0, { ok: false, reason: "invalid_window" }],
    ["issued 300 s ahead of the phone", CHALLENGE, T0 - 300, { ok: true }],
    ["issued 301 s ahead of the phone", CHALLENGE, T0 - 301, { ok: false, reason: "clock_skew" }],
  ])("%s", (_name, challenge, now, expected) => {
    expect(checkChallenge(challenge, now)).toEqual(expected);
  });

  it("checks the version before the time (gate order)", () => {
    expect(checkChallenge({ ...CHALLENGE, v: 2 }, CHALLENGE.expires_at + 999).reason).toBe(
      "unsupported_version",
    );
  });

  it("counts the seconds left", () => {
    expect(secondsLeft(CHALLENGE, T0 + 10)).toBe(50);
    expect(secondsLeft(CHALLENGE, CHALLENGE.expires_at + 5)).toBe(0);
  });
});

describe("readChallenge", () => {
  it("passes shape errors through and keeps the challenge on rule errors", () => {
    expect(readChallenge("nope", T0)).toEqual({ ok: false, reason: "not_json" });
    expect(readChallenge(JSON.stringify({ ...CHALLENGE, v: "1" }), T0)).toEqual({
      ok: false,
      reason: "not_challenge",
    });
    const late = readChallenge(JSON.stringify(CHALLENGE), CHALLENGE.expires_at + 1);
    expect(late).toEqual({ ok: false, reason: "challenge_expired", challenge: CHALLENGE });
    expect(readChallenge(JSON.stringify(CHALLENGE), T0)).toEqual({ ok: true, challenge: CHALLENGE });
  });

  it("parses a v2 challenge so it can be reported as unsupported", () => {
    expect(parseChallenge(JSON.stringify({ ...CHALLENGE, v: 2 })).ok).toBe(true);
    expect(readChallenge(JSON.stringify({ ...CHALLENGE, v: 2 }), T0).reason).toBe("unsupported_version");
  });
});

describe("signWithWallet", () => {
  it("never loads the key for a challenge it refuses", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await createWallet(store, { mnemonic: PHRASE });
    const load = vi.spyOn(store, "load");
    const late = () => (CHALLENGE.expires_at + 1) * 1000;
    const refused = await signWithWallet(store, CHALLENGE, TICKET, { now: late }).catch((e) => e);
    expect(refused).toBeInstanceOf(ChallengeError);
    expect(refused.reason).toBe("challenge_expired");
    expect(load).not.toHaveBeenCalled();
    const ok = await signWithWallet(store, CHALLENGE, TICKET, { now: () => (T0 + 1) * 1000 });
    expect(ok.v).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("uses the real clock by default", async () => {
    const store = await openWalletStore({ indexedDB: new IDBFactory() });
    await createWallet(store, { mnemonic: PHRASE });
    const old = { ...CHALLENGE, issued_at: 1_600_000_000, expires_at: 1_600_000_060 };
    await expect(signWithWallet(store, old, TICKET)).rejects.toMatchObject({ reason: "challenge_expired" });
    store.close();
  });
});
