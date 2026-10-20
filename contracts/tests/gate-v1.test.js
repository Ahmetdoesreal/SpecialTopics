// Cross-language check: the JS stack (used by wallet and gate apps) must
// reproduce the Python reference vectors byte for byte.
import { readFileSync } from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes, utf8ToBytes, concatBytes } from "@noble/hashes/utils";
import { describe, expect, it } from "vitest";

const read = (rel) => JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"));
const vectors = read("test-vectors/gate-v1.json");
const params = read("bitcoin-params.json");

const TAG = "campus-tickets/gate/v1";
const FIELDS = ["event_id", "gate_id", "ticket_id", "outpoint", "nonce", "issued_at", "expires_at"];
const FIELD_RE = {
  event_id: /^[A-Za-z0-9_-]{1,64}$/,
  gate_id: /^[A-Za-z0-9_-]{1,64}$/,
  ticket_id: /^[0-9a-f]{64}:[0-9]{1,10}$/,
  outpoint: /^[0-9a-f]{64}:[0-9]{1,10}$/,
  nonce: /^[0-9a-f]{64}$/,
};

const buildMessage = (r) =>
  utf8ToBytes(["version=1", ...FIELDS.map((f) => `${f}=${r[f]}`)].join("\n"));

const taggedHash = (tag, msg) => {
  const t = sha256(utf8ToBytes(tag));
  return sha256(concatBytes(t, t, msg));
};

const digest = (r) => taggedHash(TAG, buildMessage(r));

function verify(r) {
  if (r.v !== 1) return "unsupported_version";
  if (r.type !== "gate-response") return "malformed";
  for (const [f, re] of Object.entries(FIELD_RE)) if (!re.test(r[f])) return "malformed";
  if (!/^[0-9a-f]{128}$/.test(r.sig) || !/^0[23][0-9a-f]{64}$/.test(r.pubkey)) return "malformed";
  // noble verifies with lowS: true by default, so high-S signatures are rejected.
  return secp256k1.verify(r.sig, digest(r), r.pubkey) ? null : "bad_signature";
}

describe("gate message v1 vectors", () => {
  it("uses the v1 domain tag", () => {
    expect(vectors.tag).toBe(TAG);
  });

  for (const v of vectors.valid) {
    describe(v.description, () => {
      const r = v.response;

      it("rebuilds the exact message and digest", () => {
        expect(bytesToHex(buildMessage(r))).toBe(v.message_hex);
        expect(bytesToHex(digest(r))).toBe(v.digest_hex);
      });

      it("derives the compressed pubkey", () => {
        expect(bytesToHex(secp256k1.getPublicKey(v.privkey_test_only, true))).toBe(r.pubkey);
      });

      it("produces the same deterministic low-S signature", () => {
        const sig = secp256k1.sign(digest(r), v.privkey_test_only);
        expect(sig.hasHighS()).toBe(false);
        expect(sig.toCompactHex()).toBe(r.sig);
      });

      it("verifies", () => {
        expect(verify(r)).toBeNull();
      });
    });
  }

  for (const v of vectors.invalid) {
    it(`rejects: ${v.description}`, () => {
      expect(verify(v.response)).toBe(v.expected_reason);
    });
  }

  it("marks the high-S invalid vector as high-S", () => {
    const highS = vectors.invalid.find((v) => v.description.startsWith("high-S"));
    const sig = secp256k1.Signature.fromCompact(hexToBytes(highS.response.sig));
    expect(sig.hasHighS()).toBe(true);
  });
});

describe("bitcoin params", () => {
  it("keeps every ticket output above dust", () => {
    for (const limit of Object.values(params.dust_limit_sat)) {
      expect(params.ticket_output_value_sat).toBeGreaterThan(limit);
    }
  });
});
