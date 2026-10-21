// In-memory stand-in for services/api, shaped by contracts/openapi.yaml.
// Validates requests on its own (like the real server would) so the form's
// handling of server-side problem+json errors can be exercised before API-02.

export class ApiError extends Error {
  constructor(problem) {
    super(problem.detail ?? problem.title);
    this.name = "ApiError";
    this.status = problem.status;
    this.problem = problem;
  }
}

const EVENT_INPUT_KEYS = new Set([
  "name",
  "venue",
  "starts_at",
  "ends_at",
  "capacity",
  "price",
  "currency",
  "resale_cap",
]);
const REQUIRED = ["name", "starts_at", "ends_at", "capacity", "price", "currency", "resale_cap"];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TURKISH = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u" };

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Server-side checks for an EventInput body; returns problem+json field errors. */
export function serverValidateEvent(body) {
  const errors = [];
  const add = (field, code, message) => {
    if (!errors.some((error) => error.field === field)) errors.push({ field, code, message });
  };
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return [{ field: "", code: "invalid_body", message: "Body must be a JSON object" }];
  }
  for (const key of Object.keys(body)) {
    if (!EVENT_INPUT_KEYS.has(key)) add(`/${key}`, "unknown_field", "Unknown field");
  }
  for (const key of REQUIRED) {
    if (body[key] === undefined) add(`/${key}`, "required", "Field is required");
  }
  if (body.name !== undefined && (typeof body.name !== "string" || !body.name.length || body.name.length > 200)) {
    add("/name", "invalid", "name must be 1-200 characters");
  }
  if (body.venue !== undefined && (typeof body.venue !== "string" || body.venue.length > 200)) {
    add("/venue", "invalid", "venue must be at most 200 characters");
  }
  for (const key of ["starts_at", "ends_at"]) {
    const value = body[key];
    if (value !== undefined && (typeof value !== "string" || !DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) {
      add(`/${key}`, "invalid_date_time", `${key} must be an RFC 3339 date-time`);
    }
  }
  if (DATE_TIME.test(body.starts_at ?? "") && DATE_TIME.test(body.ends_at ?? "")) {
    if (Date.parse(body.ends_at) <= Date.parse(body.starts_at)) {
      add("/ends_at", "ends_before_start", "ends_at must be after starts_at");
    }
  }
  if (body.capacity !== undefined && !(Number.isInteger(body.capacity) && body.capacity >= 1 && body.capacity <= 300)) {
    add("/capacity", "out_of_range", "capacity must be an integer between 1 and 300");
  }
  for (const key of ["price", "resale_cap"]) {
    if (body[key] !== undefined && !isNonNegativeInteger(body[key])) {
      add(`/${key}`, "invalid_money", `${key} must be a non-negative integer in minor units`);
    }
  }
  if (body.currency !== undefined && !(typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency))) {
    add("/currency", "invalid_currency", "currency must be an ISO 4217 code");
  }
  if (isNonNegativeInteger(body.price) && isNonNegativeInteger(body.resale_cap) && body.resale_cap > body.price) {
    add("/resale_cap", "resale_cap_exceeds_price", "resale_cap must not exceed price");
  }
  return errors;
}

/** URL-safe event id from a name, matching the contract Slug pattern. */
export function slugify(name) {
  const slug = [...name]
    .map((char) => TURKISH[char] ?? char)
    .join("")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/g, "");
  return slug || "event";
}

const clone = (value) => structuredClone(value);
const wait = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

export function createMockApi({ latencyMs = 0 } = {}) {
  const events = new Map();

  function uniqueId(name) {
    const base = slugify(name);
    let id = base;
    for (let n = 2; events.has(id); n += 1) id = `${base}-${n}`;
    return id;
  }

  return {
    async createEvent(input) {
      await wait(latencyMs);
      const errors = serverValidateEvent(input);
      if (errors.length > 0) {
        throw new ApiError({
          type: "/problems/validation",
          title: "Validation failed",
          status: 422,
          code: "validation_failed",
          errors,
        });
      }
      const event = {
        ...clone(input),
        id: uniqueId(input.name),
        status: "draft",
        max_transfers: 3,
        mint_txid: null,
      };
      events.set(event.id, event);
      return clone(event);
    },

    async listEvents() {
      await wait(latencyMs);
      return [...events.values()]
        .sort((a, b) => a.starts_at.localeCompare(b.starts_at) || a.id.localeCompare(b.id))
        .map(clone);
    },

    async getEvent(id) {
      await wait(latencyMs);
      const event = events.get(id);
      if (!event) {
        throw new ApiError({
          type: "/problems/not-found",
          title: "Not found",
          status: 404,
          code: "not_found",
          detail: `No event with id ${id}`,
        });
      }
      return clone(event);
    },
  };
}
