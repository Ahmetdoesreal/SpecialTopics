// @vitest-environment jsdom
// GATE-01: permission flow and QR decoding on the gate scanner screen.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAMERA_MESSAGES, CameraGate } from "../../apps/gate-scanner/src/camera/CameraGate.jsx";

function fakeStream() {
  const track = { stop: vi.fn(), onended: null };
  return { track, stream: { getTracks: () => [track] } };
}

function domError(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

function deferred() {
  let resolveFn;
  const promise = new Promise((r) => {
    resolveFn = r;
  });
  return { promise, resolve: resolveFn };
}

let play;
beforeEach(() => {
  play = vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  play.mockRestore();
});

async function openCamera() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Kamerayı aç|Tekrar dene/ }));
  });
}

describe("CameraGate", () => {
  it("waits for a button press before asking for the camera", () => {
    const getUserMedia = vi.fn();
    render(<CameraGate mediaDevices={{ getUserMedia }} secureContext onDecode={() => {}} />);
    expect(screen.getByText("Biletleri okutmak için kamerayı açın.")).toBeTruthy();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("shows the live video once permission is granted", async () => {
    const { stream } = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    render(
      <CameraGate
        mediaDevices={{ getUserMedia }}
        secureContext
        onDecode={() => {}}
        scannerProps={{ capture: () => null }}
      />,
    );
    await openCamera();
    expect(screen.getByLabelText("Bilet tarayıcı kamera görüntüsü").srcObject).toBe(stream);
    expect(play).toHaveBeenCalled();
  });

  it("shows a waiting notice while the prompt is open", async () => {
    const pending = deferred();
    render(<CameraGate mediaDevices={{ getUserMedia: () => pending.promise }} secureContext />);
    await openCamera();
    expect(screen.getByRole("status").textContent).toMatch(/Kamera izni bekleniyor/);
    expect(screen.getByRole("button", { name: "Kamerayı aç" }).disabled).toBe(true);
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "no_camera"],
    ["NotReadableError", "in_use"],
    ["Weird", "unknown"],
  ])("explains %s and offers a retry", async (name, kind) => {
    const { stream } = fakeStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(domError(name))
      .mockResolvedValueOnce(stream);
    render(
      <CameraGate
        mediaDevices={{ getUserMedia }}
        secureContext
        scannerProps={{ capture: () => null }}
      />,
    );
    await openCamera();
    expect(screen.getByRole("alert").textContent).toContain(CAMERA_MESSAGES[kind].title);
    await openCamera();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("Bilet tarayıcı kamera görüntüsü").srcObject).toBe(stream);
  });

  it("explains insecure contexts without prompting", async () => {
    const getUserMedia = vi.fn();
    render(<CameraGate mediaDevices={{ getUserMedia }} secureContext={false} />);
    await openCamera();
    expect(screen.getByRole("alert").textContent).toContain("HTTPS");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("has a message for every error kind", async () => {
    const { CAMERA_ERRORS } = await import("../../apps/gate-scanner/src/camera/camera.js");
    for (const kind of CAMERA_ERRORS) expect(CAMERA_MESSAGES[kind]?.title).toBeTruthy();
  });

  it("stops the tracks when the camera is closed", async () => {
    const { stream, track } = fakeStream();
    render(
      <CameraGate
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => null }}
      />,
    );
    await openCamera();
    fireEvent.click(screen.getByRole("button", { name: "Kamerayı kapat" }));
    expect(track.stop).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Kamerayı aç" })).toBeTruthy();
  });

  it("stops the tracks on unmount", async () => {
    const { stream, track } = fakeStream();
    const { unmount } = render(
      <CameraGate
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => null }}
      />,
    );
    await openCamera();
    unmount();
    expect(track.stop).toHaveBeenCalled();
  });

  it("reports a disconnected camera", async () => {
    const { stream, track } = fakeStream();
    render(
      <CameraGate
        mediaDevices={{ getUserMedia: vi.fn().mockResolvedValue(stream) }}
        secureContext
        scannerProps={{ capture: () => null }}
      />,
    );
    await openCamera();
    act(() => track.onended());
    expect(screen.getByRole("alert").textContent).toContain(CAMERA_MESSAGES.ended.title);
  });

  it("releases a stream that arrives after the request was superseded", async () => {
    const late = deferred();
    const first = fakeStream();
    render(<CameraGate mediaDevices={{ getUserMedia: () => late.promise }} secureContext />);
    await openCamera();
    cleanup();
    await act(async () => {
      late.resolve(first.stream);
      await late.promise;
    });
    expect(first.track.stop).toHaveBeenCalled();
  });
});
