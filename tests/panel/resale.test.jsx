// @vitest-environment jsdom
// PANEL-02: SHACL errors by code, the resale rule editor and the mock's PUT/DELETE.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createMockApi } from "../../apps/organizer-panel/src/api/mockApi.js";
import { App } from "../../apps/organizer-panel/src/App.jsx";
import {
  accessProblemText,
  failureNotice,
  fieldErrorMessage,
  problemFieldErrors,
} from "../../apps/organizer-panel/src/events/serverErrors.js";
import { ResaleRuleEditor } from "../../apps/organizer-panel/src/resale/ResaleRuleEditor.jsx";
import {
  capFromRule,
  capPercent,
  eventInput,
  ruleForCap,
} from "../../apps/organizer-panel/src/resale/resaleRule.js";
import { assertValid, validateEvent, validateEventInput } from "./contract.js";

afterEach(cleanup);

const INPUT = {
  name: "Bahar Şenliği 2027",
  venue: "Amfi",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 25000,
};

describe("server field errors", () => {
  // Every code services/api emits for an EventInput (validation.py and jsonld.py).
  const api = resolve(import.meta.dirname, "../../services/api/src/campus_tickets_api/events");
  const source = ["validation.py", "jsonld.py"].map((f) => readFileSync(resolve(api, f), "utf8")).join("\n");
  const serverCodes = new Set(
    [...source.matchAll(/(?:code = |"\/[a-z_{}]*", |add\(f?"[^"]*", )"([a-z_]+)"/g)].map((m) => m[1]),
  );

  it("finds the server's codes", () => {
    for (const code of ["required", "out_of_range", "invalid_money", "ends_before_start", "resale_cap_exceeds_price"]) {
      expect(serverCodes.has(code)).toBe(true);
    }
  });

  it("has a Turkish text for every field code the server sends", () => {
    const generic = new Set(["unknown_field", "invalid_body", "invalid_event", "invalid"]);
    for (const code of serverCodes) {
      if (generic.has(code)) continue;
      const text = fieldErrorMessage({ field: "/capacity", code, message: "ENGLISH" });
      expect(text, code).not.toBe("ENGLISH");
    }
  });

  it("maps SHACL violations to the panel's fields and messages", () => {
    const errors = problemFieldErrors({
      errors: [
        { field: "/ends_at", code: "ends_before_start", message: "startDate must be before endDate" },
        { field: "/resale_cap", code: "resale_cap_exceeds_price", message: "resaleCap <= price" },
        { field: "/currency", code: "invalid_currency", message: "ISO 4217" },
        { field: "/name", code: "invalid", message: "1..200" },
        { field: "/price", code: "required", message: "Field is required" },
        { field: "/organizer", code: "invalid_event", message: "Organizer missing" },
      ],
    });
    expect(errors.map((e) => [e.pointer, e.message])).toEqual([
      ["/ends_at", "Bitiş, başlangıçtan sonra olmalıdır."],
      ["/resale_cap", "Yeniden satış üst sınırı fiyatı aşamaz."],
      ["/currency", "Desteklenen para birimleri: TRY, EUR, USD."],
      ["/name", "Etkinlik adı 1–200 karakter olmalıdır."],
      ["/price", "Fiyat zorunludur."],
      ["/organizer", "Organizer missing"],
    ]);
  });

  it("explains access failures", () => {
    const problem = (status) => new ApiError({ status, title: "x", type: "x", code: "x" });
    expect(accessProblemText(problem(401))).toContain("anahtarı");
    expect(accessProblemText(problem(403))).toContain("yetkisi yok");
    expect(accessProblemText(problem(503))).toContain("Veri deposu");
    expect(accessProblemText(problem(0))).toContain("ulaşılamadı");
    expect(accessProblemText(new TypeError("Failed to fetch"))).toContain("ulaşılamadı");
    expect(accessProblemText(problem(409))).toBeNull();
    expect(failureNotice(problem(409), "Olmadı.")).toMatchObject({ tone: "danger", title: "Olmadı." });
    expect(failureNotice(new Error("boom"), "Olmadı.").message).toContain("ulaşılamadı");
  });
});

describe("resale rule", () => {
  it("computes the cap from a percent (rounded down) or an amount", () => {
    expect(capFromRule({ mode: "percent", value: "80" }, 25000)).toEqual({ cap: 20000 });
    expect(capFromRule({ mode: "percent", value: "33" }, 999)).toEqual({ cap: 329 });
    expect(capFromRule({ mode: "percent", value: "0" }, 25000)).toEqual({ cap: 0 });
    expect(capFromRule({ mode: "amount", value: "199,90" }, 25000)).toEqual({ cap: 19990 });
    expect(capFromRule({ mode: "amount", value: "250" }, 25000)).toEqual({ cap: 25000 });
  });

  it("rejects caps above the price and malformed values", () => {
    expect(capFromRule({ mode: "percent", value: "101" }, 25000).error).toBeTruthy();
    expect(capFromRule({ mode: "percent", value: "12.5" }, 25000).error).toBeTruthy();
    expect(capFromRule({ mode: "amount", value: "250,01" }, 25000).error).toContain("aşamaz");
    expect(capFromRule({ mode: "amount", value: "abc" }, 25000).error).toBeTruthy();
    expect(capFromRule({ mode: "amount", value: " " }, 25000).error).toBeTruthy();
    expect(capFromRule({ mode: "other", value: "1" }, 25000).error).toBeTruthy();
  });

  it("shows an existing cap as a whole percent when it is one", () => {
    expect(ruleForCap(20000, 25000)).toEqual({ mode: "percent", value: "80" });
    expect(ruleForCap(19990, 25000)).toEqual({ mode: "amount", value: "199,90" });
    expect(ruleForCap(0, 0)).toEqual({ mode: "amount", value: "0,00" });
    expect(capPercent(19990, 25000)).toBe(80);
    expect(capPercent(0, 0)).toBe(100);
  });

  it("builds a contract-valid PUT body from an event", () => {
    const event = { ...INPUT, id: "x", status: "draft", max_transfers: 3, mint_txid: null };
    const body = eventInput(event, { resale_cap: 20000 });
    assertValid(validateEventInput, body);
    expect(body.resale_cap).toBe(20000);
    expect("venue" in eventInput({ ...event, venue: undefined })).toBe(false);
  });
});

describe("mock replaceEvent / deleteEvent", () => {
  it("replaces a draft and keeps the server fields", async () => {
    const api = createMockApi();
    const event = await api.createEvent(INPUT);
    const saved = await api.replaceEvent(event.id, { ...INPUT, resale_cap: 20000 });
    assertValid(validateEvent, saved);
    expect(saved).toMatchObject({ id: event.id, status: "draft", resale_cap: 20000, max_transfers: 3 });
  });

  it("refuses invalid input, unknown ids and non-drafts", async () => {
    const api = createMockApi({ mintStepMs: 5 });
    const event = await api.createEvent(INPUT);
    await expect(api.replaceEvent(event.id, { ...INPUT, resale_cap: 30000 })).rejects.toMatchObject({ status: 422 });
    await expect(api.replaceEvent("nope", INPUT)).rejects.toMatchObject({ status: 404 });
    await api.mintEvent(event.id);
    await expect(api.replaceEvent(event.id, INPUT)).rejects.toMatchObject({
      status: 409,
      problem: { code: "event_not_editable" },
    });
    await expect(api.deleteEvent(event.id)).rejects.toMatchObject({ status: 409 });
  });

  it("deletes a draft", async () => {
    const api = createMockApi();
    const event = await api.createEvent(INPUT);
    expect(await api.deleteEvent(event.id)).toBeNull();
    expect(await api.listEvents()).toEqual([]);
  });
});

describe("ResaleRuleEditor", () => {
  const draft = { ...INPUT, id: "bahar", status: "draft", max_transfers: 3, mint_txid: null };
  const value = () => screen.getByLabelText(/Yüzde|Tutar/);

  it("lists only drafts and says when there are none", () => {
    render(<ResaleRuleEditor api={{}} events={[{ ...draft, status: "minted" }]} />);
    expect(screen.getByText(/taslak etkinlik yok/)).toBeTruthy();
  });

  it("starts from the event's cap and saves a new percent rule with PUT", async () => {
    const replaceEvent = vi.fn(async (id, body) => ({ ...draft, ...body }));
    const onSaved = vi.fn();
    render(<ResaleRuleEditor api={{ replaceEvent }} events={[draft]} onSaved={onSaved} />);
    expect(value().value).toBe("100");
    expect(screen.getByTestId("resale-cap").textContent).toBe("250.00 TRY (fiyatın %100)");
    expect(screen.getByText("En çok 3 devir")).toBeTruthy();
    const save = screen.getByRole("button", { name: "Kuralı kaydet" });
    expect(save.disabled).toBe(true); // nothing changed yet

    fireEvent.change(value(), { target: { value: "80" } });
    expect(screen.getByTestId("resale-cap").textContent).toBe("200.00 TRY (fiyatın %80)");
    await act(async () => fireEvent.click(save));
    expect(replaceEvent).toHaveBeenCalledWith("bahar", { ...INPUT, resale_cap: 20000 });
    assertValid(validateEventInput, replaceEvent.mock.calls[0][1]);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ resale_cap: 20000 }));
    expect(screen.getByRole("status").textContent).toContain("200.00 TRY");
  });

  it("switches to an amount and checks it against the price before sending", async () => {
    const replaceEvent = vi.fn();
    render(<ResaleRuleEditor api={{ replaceEvent }} events={[draft]} />);
    fireEvent.change(screen.getByLabelText("Üst sınır türü"), { target: { value: "amount" } });
    fireEvent.change(value(), { target: { value: "300" } });
    expect(screen.getByTestId("resale-cap").textContent).toBe("—");
    fireEvent.submit(value().closest("form"));
    expect(replaceEvent).not.toHaveBeenCalled();
    expect(value().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Yeniden satış üst sınırı fiyatı aşamaz.")).toBeTruthy();
  });

  it("shows the server's SHACL error on the field and other failures as a notice", async () => {
    const replaceEvent = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError({
          type: "/problems/validation",
          title: "Validation failed",
          status: 422,
          code: "validation_failed",
          errors: [{ field: "/resale_cap", code: "resale_cap_exceeds_price", message: "resaleCap <= price" }],
        }),
      )
      .mockRejectedValueOnce(
        new ApiError({ type: "/problems/conflict", title: "Conflict", status: 409, code: "event_not_editable" }),
      );
    render(<ResaleRuleEditor api={{ replaceEvent }} events={[draft]} />);
    fireEvent.change(value(), { target: { value: "90" } });
    await act(async () => fireEvent.submit(value().closest("form")));
    expect(value().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Yeniden satış üst sınırı fiyatı aşamaz.")).toBeTruthy();

    fireEvent.change(value(), { target: { value: "70" } });
    await act(async () => fireEvent.submit(value().closest("form")));
    expect(screen.getByRole("alert").textContent).toContain("mint başladıktan sonra değiştirilemez");
  });

  it("saves through the mock API end to end", async () => {
    const api = createMockApi();
    const created = await api.createEvent(INPUT);
    render(<ResaleRuleEditor api={api} events={[created]} />);
    fireEvent.change(value(), { target: { value: "50" } });
    await act(async () => fireEvent.submit(value().closest("form")));
    expect((await api.getEvent(created.id)).resale_cap).toBe(12500);
  });

  it("keeps the saved notice when the event list refreshes in the App", async () => {
    const api = createMockApi();
    await api.createEvent(INPUT);
    render(<App api={api} />);
    await act(async () => {});
    fireEvent.change(value(), { target: { value: "80" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Kuralı kaydet" })));
    await act(async () => {});
    expect(screen.getByText("Yeniden satış kuralı kaydedildi.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Kuralı kaydet" }).disabled).toBe(true);
  });
});
