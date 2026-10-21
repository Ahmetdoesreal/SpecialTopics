// GATE-01: camera access helpers (no DOM needed).
import { describe, expect, it, vi } from "vitest";
import {
  CAMERA_ERRORS,
  VIDEO_CONSTRAINTS,
  classifyCameraError,
  queryCameraPermission,
  requestCamera,
  stopStream,
} from "../../apps/gate-scanner/src/camera/camera.js";

function domError(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

function fakeStream() {
  const track = { stop: vi.fn(), onended: null };
  return { track, stream: { getTracks: () => [track] } };
}

describe("classifyCameraError", () => {
  it.each([
    ["NotAllowedError", "denied"],
    ["PermissionDeniedError", "denied"],
    ["SecurityError", "denied"],
    ["NotFoundError", "no_camera"],
    ["DevicesNotFoundError", "no_camera"],
    ["OverconstrainedError", "no_camera"],
    ["NotReadableError", "in_use"],
    ["TrackStartError", "in_use"],
    ["AbortError", "in_use"],
    ["TypeError", "unsupported"],
    ["SomethingElse", "unknown"],
  ])("%s -> %s", (name, kind) => {
    expect(classifyCameraError(domError(name))).toBe(kind);
    expect(CAMERA_ERRORS).toContain(kind);
  });

  it("treats missing errors as unknown", () => {
    expect(classifyCameraError(undefined)).toBe("unknown");
    expect(classifyCameraError("oops")).toBe("unknown");
  });
});

describe("requestCamera", () => {
  it("asks for the rear camera, video only", async () => {
    const { stream } = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    const result = await requestCamera({ mediaDevices: { getUserMedia }, secureContext: true });
    expect(result).toEqual({ status: "granted", stream });
    expect(getUserMedia).toHaveBeenCalledWith({ video: VIDEO_CONSTRAINTS, audio: false });
    expect(VIDEO_CONSTRAINTS.facingMode).toEqual({ ideal: "environment" });
  });

  it("refuses insecure contexts without prompting", async () => {
    const getUserMedia = vi.fn();
    const result = await requestCamera({ mediaDevices: { getUserMedia }, secureContext: false });
    expect(result).toMatchObject({ status: "error", kind: "insecure" });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("reports unsupported browsers", async () => {
    expect(await requestCamera({ mediaDevices: undefined, secureContext: true })).toMatchObject({
      status: "error",
      kind: "unsupported",
    });
    expect(await requestCamera({ mediaDevices: {}, secureContext: true })).toMatchObject({
      kind: "unsupported",
    });
  });

  it("resolves (never rejects) with the classified error", async () => {
    const error = domError("NotAllowedError");
    const getUserMedia = vi.fn().mockRejectedValue(error);
    const result = await requestCamera({ mediaDevices: { getUserMedia }, secureContext: true });
    expect(result).toEqual({ status: "error", kind: "denied", error });
  });
});

describe("queryCameraPermission", () => {
  it("returns the permission state", async () => {
    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    expect(await queryCameraPermission({ query })).toBe("prompt");
    expect(query).toHaveBeenCalledWith({ name: "camera" });
  });

  it("returns null when the API is missing or throws", async () => {
    expect(await queryCameraPermission(undefined)).toBeNull();
    expect(await queryCameraPermission({ query: vi.fn().mockRejectedValue(new TypeError()) })).toBeNull();
  });
});

describe("stopStream", () => {
  it("stops every track and tolerates null", () => {
    const { track, stream } = fakeStream();
    stopStream(stream);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(() => stopStream(null)).not.toThrow();
  });
});
