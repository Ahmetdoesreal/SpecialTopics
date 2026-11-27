// @vitest-environment jsdom
// GATE-06: the compact answer QR (contracts/gate-message-v1.md section 7).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  base45Decode,
  base45Encode,
  COMPACT_BYTES,
  COMPACT_PREFIX,
  decodeCompactResponse,
  encodeCompactResponse,
  expandCompactResponse,
  isCompactResponse,
} from "../../packages/ui/src/gatePayload.js";
import { decodeImageData, qrMatrix } from "../../packages/ui/src/index.js";
import { parseGateResponse } from "../../apps/gate-scanner/src/checkin/parseResponse.js";
import { isWellFormed, verifySignature } from "../../apps/gate-scanner/src/offline/verifyOffline.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(here, "../../contracts/test-vectors/gate-v1.json"), "utf8"));
const text = (s) => new TextEncoder().encode(s);

describe("base45 (RFC 9285)", () => {
  it.each([
    ["AB", "BB8"],
    ["Hello!!", "%69 VD92EX0"],
    ["base-45", "UJCLQE7W581"],
    ["ietf!", "QED8WEX0"],
    ["", ""],
  ])("%j <-> %j", (plain, encoded) => {
    expect(base45Encode(text(plain))).toBe(encoded);
    expect(new TextDecoder().decode(base45Decode(encoded))).toBe(plain);
  });

  it("refuses what is not base45", () => {
    expect(base45Decode("GGW")).toBe(null); // 65536: above two bytes
    expect(base45Decode("aB8")).toBe(null); // lower case
    expect(base45Decode("BB8B")).toBe(null); // a lone character
    expect(base45Decode(":0")).toEqual(Uint8Array.from([44])); // 44 + 0 * 45
    expect(base45Decode(":Z")).toBe(null); // 44 + 35 * 45: above one byte
  });

  it("round-trips every byte value", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => 255 - i);
    expect(base45Decode(base45Encode(bytes))).toEqual(bytes);
    expect(base45Decode(base45Encode(bytes.slice(1)))).toEqual(bytes.slice(1));
  });
});

describe("compact answers against the contract's vectors", () => {
  it.each(vectors.compact.map((c) => [c.description, c]))("%s", (_description, vector) => {
    const { challenge, response } = vectors.valid[vector.valid_index];
    expect(encodeCompactResponse(response)).toBe(vector.qr_text);
    expect(vector.qr_text).toMatch(/^CTG1:[0-9A-Z $%*+\-./:]{302}$/);
    const fields = decodeCompactResponse(vector.qr_text);
    expect(expandCompactResponse(fields, challenge)).toEqual(response);
  });

  it.each(vectors.compact_invalid.map((c) => [c.description, c.qr_text]))("refuses %s", (_d, qrText) => {
    expect(isCompactResponse(qrText)).toBe(true);
    expect(decodeCompactResponse(qrText)).toBe(null);
  });

  it("carries 201 bytes and refuses answers it cannot carry", () => {
    expect(COMPACT_BYTES).toBe(201);
    const { response } = vectors.valid[0];
    expect(() => encodeCompactResponse({ ...response, nonce: "xy" })).toThrow();
    expect(() => encodeCompactResponse({ ...response, sig: "00" })).toThrow();
    expect(() => encodeCompactResponse({ ...response, pubkey: `04${"11".repeat(32)}` })).toThrow();
    expect(() => encodeCompactResponse({ ...response, outpoint: `${"ab".repeat(32)}:4294967296` })).toThrow();
    const big = { ...response, ticket_id: `${"ab".repeat(32)}:4294967295` };
    expect(decodeCompactResponse(encodeCompactResponse(big)).ticket_id).toBe(big.ticket_id);
    expect(isCompactResponse(JSON.stringify(response))).toBe(false);
    expect(decodeCompactResponse(`${COMPACT_PREFIX}`)).toBe(null);
  });
});

describe("the QR code", () => {
  it("is a 57-module alphanumeric code instead of a 93-module byte one", () => {
    const { response } = vectors.valid[0];
    expect(qrMatrix(JSON.stringify(response))).toHaveLength(93);
    expect(qrMatrix(encodeCompactResponse(response))).toHaveLength(57);
  });

  it("reads back through jsQR", () => {
    const qrText = vectors.compact[0].qr_text;
    const matrix = qrMatrix(qrText);
    const scale = 3;
    const size = (matrix.length + 8) * scale;
    const data = new Uint8ClampedArray(size * size * 4).fill(255);
    matrix.forEach((cells, row) =>
      cells.forEach((dark, col) => {
        if (!dark) return;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            const i = (((row + 4) * scale + dy) * size + (col + 4) * scale + dx) * 4;
            data[i] = data[i + 1] = data[i + 2] = 0;
          }
        }
      }),
    );
    expect(decodeImageData({ data, width: size, height: size })).toBe(qrText);
  });

  it("keeps byte mode for any other text", () => {
    // Lower case is not in the alphanumeric set: the challenge JSON stays as it was.
    expect(qrMatrix("A".repeat(30))).toHaveLength(25); // alphanumeric: version 2
    expect(qrMatrix("a".repeat(30))).toHaveLength(29); // bytes: version 3
    expect(qrMatrix("ŞÇ".repeat(5))).toHaveLength(25); // 20 UTF-8 bytes, as before
  });
});

describe("the gate", () => {
  const { challenge, response } = vectors.valid[0];
  const qrText = vectors.compact[0].qr_text;

  it("rebuilds the full answer for its current challenge", () => {
    expect(parseGateResponse(qrText, challenge)).toEqual({ ok: true, response, compact: true });
  });

  it("names the nonce and ticket of an answer for another challenge", () => {
    expect(parseGateResponse(qrText, { ...challenge, nonce: "00".repeat(32) })).toEqual({
      ok: false,
      reason: "other_challenge",
      nonce: response.nonce,
      ticketId: response.ticket_id,
    });
  });

  it("calls a compact answer that did not read whole malformed", () => {
    for (const { qr_text: broken } of vectors.compact_invalid) {
      expect(parseGateResponse(broken, challenge)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("rebuilds an answer whose signature verifies like the JSON one", () => {
    const expanded = parseGateResponse(qrText, challenge).response;
    expect(isWellFormed(expanded)).toBe(true);
    expect(verifySignature(expanded)).toBe(true);
    const other = { ...challenge, issued_at: challenge.issued_at + 1 }; // not what was signed
    expect(verifySignature(expandCompactResponse(decodeCompactResponse(qrText), other))).toBe(false);
  });
});
