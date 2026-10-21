// PANEL-01: the mock API answers in the shapes defined by contracts/openapi.yaml.
import { describe, expect, it } from "vitest";
import {
  ApiError,
  createMockApi,
  serverValidateEvent,
  slugify,
} from "../../apps/organizer-panel/src/api/mockApi.js";
import {
  assertValid,
  validateEvent,
  validateEventInput,
  validateEventSchemaAsWritten,
  validateProblem,
} from "./contract.js";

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

async function problemOf(promise) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    assertValid(validateProblem, error.problem);
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("createEvent", () => {
  it("returns a contract-valid draft Event", async () => {
    const event = await createMockApi().createEvent(INPUT);
    assertValid(validateEvent, event);
    expect(event).toMatchObject({ ...INPUT, id: "bahar-senligi-2027", status: "draft" });
    expect(event.max_transfers).toBe(3);
    expect(event.mint_txid).toBeNull();
  });

  it("gives duplicate names unique ids", async () => {
    const api = createMockApi();
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await api.createEvent(INPUT)).id);
    expect(ids).toEqual(["bahar-senligi-2027", "bahar-senligi-2027-2", "bahar-senligi-2027-3"]);
  });

  it("rejects invalid bodies with a 422 problem+json listing field errors", async () => {
    const error = await problemOf(
      createMockApi().createEvent({ ...INPUT, capacity: 0, resale_cap: 30000, extra: 1 }),
    );
    expect(error.status).toBe(422);
    expect(error.problem.code).toBe("validation_failed");
    expect(error.problem.errors.map((e) => [e.field, e.code])).toEqual([
      ["/extra", "unknown_field"],
      ["/capacity", "out_of_range"],
      ["/resale_cap", "resale_cap_exceeds_price"],
    ]);
  });

  it("does not store rejected events or leak references", async () => {
    const api = createMockApi();
    await problemOf(api.createEvent({}));
    const created = await api.createEvent(INPUT);
    created.name = "changed";
    expect((await api.getEvent(created.id)).name).toBe(INPUT.name);
    expect(await api.listEvents()).toHaveLength(1);
  });
});

describe("serverValidateEvent", () => {
  it("accepts exactly what the contract accepts for these samples", () => {
    const samples = [
      INPUT,
      { ...INPUT, venue: undefined },
      { ...INPUT, capacity: 301 },
      { ...INPUT, price: -1 },
      { ...INPUT, currency: "try" },
      { ...INPUT, starts_at: "2027-05-14 15:00" },
      { ...INPUT, name: "" },
      { ...INPUT, unknown: true },
    ].map((sample) => JSON.parse(JSON.stringify(sample)));
    for (const sample of samples) {
      expect(serverValidateEvent(sample).length === 0, JSON.stringify(sample)).toBe(
        validateEventInput(sample),
      );
    }
  });

  it("additionally enforces the resale and time-order rules", () => {
    expect(serverValidateEvent({ ...INPUT, resale_cap: 25001 })[0].code).toBe("resale_cap_exceeds_price");
    expect(serverValidateEvent({ ...INPUT, ends_at: INPUT.starts_at })[0].code).toBe("ends_before_start");
  });

  it("rejects non-object bodies", () => {
    expect(serverValidateEvent(null)[0].code).toBe("invalid_body");
    expect(serverValidateEvent([])[0].code).toBe("invalid_body");
  });
});

describe("listEvents and getEvent", () => {
  it("lists contract-valid events ordered by start time", async () => {
    const api = createMockApi();
    await api.createEvent({ ...INPUT, name: "Later", starts_at: "2027-06-01T15:00:00Z", ends_at: "2027-06-01T20:00:00Z" });
    await api.createEvent({ ...INPUT, name: "Earlier" });
    const events = await api.listEvents();
    expect(events.map((e) => e.name)).toEqual(["Earlier", "Later"]);
    events.forEach((event) => assertValid(validateEvent, event));
  });

  it("returns a 404 problem for unknown ids", async () => {
    const error = await problemOf(createMockApi().getEvent("nope"));
    expect(error.status).toBe(404);
    expect(error.problem.code).toBe("not_found");
  });
});

describe("slugify", () => {
  it.each([
    ["Bahar Şenliği 2027", "bahar-senligi-2027"],
    ["İÇİ ÖĞÜŞ ç", "ici-ogus-c"],
    ["Café — Jazz!", "cafe-jazz"],
    ["!!!", "event"],
  ])("%j -> %j", (name, slug) => {
    expect(slugify(name)).toBe(slug);
  });

  it("stays within the contract Slug pattern even for long names", () => {
    const slug = slugify("Çok ".repeat(40));
    expect(slug).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(`${slug}-999`).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
});

describe("contracts/openapi.yaml Event schema", () => {
  it("KNOWN BUG: rejects every event because EventInput forbids extra properties", async () => {
    // When contracts/ is fixed this assertion fails: switch contract.js back to the
    // Event schema directly and delete this test.
    const event = await createMockApi().createEvent(INPUT);
    expect(validateEventSchemaAsWritten(event)).toBe(false);
  });
});
