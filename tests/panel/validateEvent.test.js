// PANEL-01: client-side event validation produces contract-valid EventInput.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EMPTY_EVENT_FORM,
  FIELD_BY_POINTER,
  localDateTimeToIso,
  validateEventForm,
} from "../../apps/organizer-panel/src/events/validateEvent.js";
import { assertValid, validateEventInput } from "./contract.js";

const VALID = {
  ...EMPTY_EVENT_FORM,
  name: "  Bahar Şenliği 2027 ",
  venue: "Amfi",
  startsAt: "2027-05-14T18:00",
  endsAt: "2027-05-14T23:00",
  capacity: "300",
  price: "250",
  currency: "TRY",
  resaleCap: "250,00",
};

let previousTz;
beforeAll(() => {
  previousTz = process.env.TZ;
  process.env.TZ = "Europe/Istanbul"; // UTC+3, no DST
});
afterAll(() => {
  process.env.TZ = previousTz;
});

const errorCodes = (values) =>
  Object.fromEntries(
    Object.entries(validateEventForm(values).errors).map(([pointer, e]) => [pointer, e.code]),
  );

describe("localDateTimeToIso", () => {
  it("converts local datetime-local values to UTC without milliseconds", () => {
    expect(localDateTimeToIso("2027-05-14T18:00")).toBe("2027-05-14T15:00:00Z");
    expect(localDateTimeToIso("2027-05-14T18:00:30")).toBe("2027-05-14T15:00:30Z");
  });

  it.each(["", "2027-05-14", "14.05.2027 18:00", "2027-13-40T99:99", null])("rejects %j", (v) => {
    expect(localDateTimeToIso(v)).toBeNull();
  });
});

describe("validateEventForm", () => {
  it("builds a contract-valid EventInput from valid form values", () => {
    const { payload, errors } = validateEventForm(VALID);
    expect(errors).toEqual({});
    expect(payload).toEqual({
      name: "Bahar Şenliği 2027",
      venue: "Amfi",
      starts_at: "2027-05-14T15:00:00Z",
      ends_at: "2027-05-14T20:00:00Z",
      capacity: 300,
      price: 25000,
      currency: "TRY",
      resale_cap: 25000,
    });
    assertValid(validateEventInput, payload);
  });

  it("omits an empty venue", () => {
    const { payload } = validateEventForm({ ...VALID, venue: "   " });
    expect(payload).not.toHaveProperty("venue");
    assertValid(validateEventInput, payload);
  });

  it("reports every missing required field", () => {
    expect(errorCodes(EMPTY_EVENT_FORM)).toEqual({
      "/name": "required",
      "/starts_at": "required",
      "/ends_at": "required",
      "/capacity": "required",
      "/price": "required",
      "/resale_cap": "required",
    });
  });

  it.each([
    [{ name: "x".repeat(201) }, "/name", "too_long"],
    [{ venue: "x".repeat(201) }, "/venue", "too_long"],
    [{ endsAt: "2027-05-14T18:00" }, "/ends_at", "ends_before_start"],
    [{ endsAt: "2027-05-14T17:00" }, "/ends_at", "ends_before_start"],
    [{ capacity: "0" }, "/capacity", "out_of_range"],
    [{ capacity: "301" }, "/capacity", "out_of_range"],
    [{ capacity: "12.5" }, "/capacity", "out_of_range"],
    [{ price: "abc" }, "/price", "invalid_money"],
    [{ currency: "GBP" }, "/currency", "unsupported_currency"],
    [{ resaleCap: "250,01" }, "/resale_cap", "resale_cap_exceeds_price"],
    [{ resaleCap: "-5" }, "/resale_cap", "invalid_money"],
  ])("%j -> %s %s", (override, pointer, code) => {
    expect(errorCodes({ ...VALID, ...override })).toEqual({ [pointer]: code });
  });

  it("accepts boundary values: capacity 1 and 300, resale cap equal to or below price, free events", () => {
    for (const override of [
      { capacity: "1" },
      { capacity: "300" },
      { resaleCap: "250" },
      { resaleCap: "0" },
      { price: "0", resaleCap: "0" },
    ]) {
      const { payload } = validateEventForm({ ...VALID, ...override });
      assertValid(validateEventInput, payload);
    }
  });

  it("uses the contract's resale error code", () => {
    // Same code as the ValidationError example in contracts/openapi.yaml.
    expect(errorCodes({ ...VALID, resaleCap: "300" })["/resale_cap"]).toBe("resale_cap_exceeds_price");
  });

  it("maps every pointer to a form field", () => {
    expect(Object.keys(FIELD_BY_POINTER).sort()).toEqual(
      ["/capacity", "/currency", "/ends_at", "/name", "/price", "/resale_cap", "/starts_at", "/venue"],
    );
  });
});
