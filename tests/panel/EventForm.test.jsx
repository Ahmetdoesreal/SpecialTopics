// @vitest-environment jsdom
// PANEL-01: the event form validates on the client and handles API outcomes.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import { EventForm } from "../../apps/organizer-panel/src/events/EventForm.jsx";
import { assertValid, validateEventInput } from "./contract.js";

let previousTz;
beforeAll(() => {
  previousTz = process.env.TZ;
  process.env.TZ = "Europe/Istanbul";
});
afterAll(() => {
  process.env.TZ = previousTz;
});
afterEach(cleanup);

const field = (label) => screen.getByLabelText(label, { exact: false });
const type = (label, value) => fireEvent.change(field(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: /oluştur/i }));

function fillValid() {
  type("Etkinlik adı", "Bahar Şenliği");
  type("Başlangıç", "2027-05-14T18:00");
  type("Bitiş", "2027-05-14T23:00");
  type("Kapasite", "300");
  type("Fiyat", "250");
  type("Yeniden satış üst sınırı", "250,00");
}

describe("EventForm", () => {
  it("shows field errors, a summary and focuses the first invalid field", () => {
    const api = { createEvent: vi.fn() };
    render(<EventForm api={api} />);
    type("Etkinlik adı", "Bahar");
    type("Kapasite", "500");
    type("Fiyat", "250");
    type("Yeniden satış üst sınırı", "300");
    submit();
    expect(api.createEvent).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Formda 4 hata var.");
    expect(field("Kapasite").getAttribute("aria-invalid")).toBe("true");
    expect(field("Yeniden satış üst sınırı").getAttribute("aria-describedby")).toContain("error");
    expect(screen.getByText("Yeniden satış üst sınırı fiyatı aşamaz.")).toBeTruthy();
    expect(document.activeElement).toBe(field("Başlangıç"));
  });

  it("clears a field's error as soon as it is edited", () => {
    render(<EventForm api={{ createEvent: vi.fn() }} />);
    submit();
    expect(field("Etkinlik adı").getAttribute("aria-invalid")).toBe("true");
    type("Etkinlik adı", "B");
    expect(field("Etkinlik adı").hasAttribute("aria-invalid")).toBe(false);
  });

  it("sends a contract-valid payload, reports success and resets", async () => {
    const api = createMockApi();
    const spy = vi.spyOn(api, "createEvent");
    const onCreated = vi.fn();
    render(<EventForm api={api} onCreated={onCreated} />);
    fillValid();
    await act(async () => submit());
    const payload = spy.mock.calls[0][0];
    assertValid(validateEventInput, payload);
    expect(payload).toMatchObject({ starts_at: "2027-05-14T15:00:00Z", price: 25000, resale_cap: 25000 });
    expect(screen.getByRole("status").textContent).toContain("Bahar Şenliği · 300 bilet · 250.00 TRY");
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "bahar-senligi" }));
    expect(field("Etkinlik adı").value).toBe("");
  });

  it("maps 422 problem+json field errors from the API onto the form", async () => {
    const api = {
      createEvent: vi.fn().mockRejectedValue(
        new ApiError({
          type: "/problems/validation",
          title: "Validation failed",
          status: 422,
          code: "validation_failed",
          errors: [
            { field: "/name", code: "duplicate", message: "Bu adla bir etkinlik var." },
            { field: "/organizer", code: "invalid", message: "Organizatör geçersiz." },
          ],
        }),
      ),
    };
    render(<EventForm api={api} />);
    fillValid();
    await act(async () => submit());
    expect(field("Etkinlik adı").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Bu adla bir etkinlik var.")).toBeTruthy();
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toContain("Formda 2 hata var.");
    expect(alert).toContain("Organizatör geçersiz.");
    expect(field("Etkinlik adı").value).toBe("Bahar Şenliği");
  });

  it("reports network failures without losing the input", async () => {
    const api = { createEvent: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) };
    render(<EventForm api={api} />);
    fillValid();
    await act(async () => submit());
    expect(screen.getByRole("alert").textContent).toContain("Etkinlik oluşturulamadı.");
    expect(field("Kapasite").value).toBe("300");
  });

  it("disables submit while the request is in flight and ignores double submits", async () => {
    let resolve;
    const api = { createEvent: vi.fn(() => new Promise((r) => (resolve = r))) };
    render(<EventForm api={api} />);
    fillValid();
    await act(async () => submit());
    const button = screen.getByRole("button", { name: "Oluşturuluyor…" });
    expect(button.disabled).toBe(true);
    fireEvent.submit(button.closest("form"));
    expect(api.createEvent).toHaveBeenCalledTimes(1);
    await act(async () =>
      resolve({ id: "x", name: "Bahar Şenliği", capacity: 300, price: 25000, currency: "TRY" }),
    );
    expect(screen.getByRole("button", { name: "Etkinliği oluştur" }).disabled).toBe(false);
  });

  it("dismisses the notice", () => {
    render(<EventForm api={{ createEvent: vi.fn() }} />);
    submit();
    fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("App", () => {
  it("adds a created event to the event list", async () => {
    render(<App api={createMockApi()} />);
    await act(async () => {});
    fillValid();
    await act(async () => submit());
    const region = screen.getByRole("region", { name: "Etkinlikler" });
    expect(region.textContent).toContain("bahar-senligi");
    expect(region.textContent).toContain("Taslak");
  });
});
