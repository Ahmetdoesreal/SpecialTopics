// PANEL-02: the HTTP client sends what contracts/openapi.yaml asks for (paths,
// methods, the organizer bearer token on x-roles operations) and turns
// problem+json answers into ApiError.
import { describe, expect, it, vi } from "vitest";
import { createHttpApi, NETWORK_PROBLEM } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError } from "../../apps/organizer-panel/src/api/mockApi.js";
import { openapi } from "./contract.js";

const INPUT = {
  name: "Bahar Şenliği 2027",
  starts_at: "2027-05-14T15:00:00Z",
  ends_at: "2027-05-14T20:00:00Z",
  capacity: 300,
  price: 25000,
  currency: "TRY",
  resale_cap: 20000,
};
const PUBKEY = `02${"ab".repeat(32)}`;
const TICKET = `${"cd".repeat(32)}:4`;

function json(status, body, type = "application/json") {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": type },
  });
}

function recorder(response = () => json(200, {})) {
  const calls = [];
  const fetch = vi.fn(async (url, init) => {
    calls.push({ url, ...init, headers: init.headers, body: init.body && JSON.parse(init.body) });
    return response(url, init);
  });
  return { calls, fetch };
}

/** "/events/{event_id}" style template -> RegExp matching a concrete path. */
function operationFor(method, url) {
  const path = new URL(url, "http://panel.test").pathname.replace(/^\/api/, "");
  for (const [template, item] of Object.entries(openapi.paths)) {
    const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    const operation = item[method.toLowerCase()];
    if (pattern.test(path) && operation) return operation;
  }
  return null;
}

const CALLS = [
  ["createEvent", (api) => api.createEvent(INPUT)],
  ["listEvents", (api) => api.listEvents()],
  ["getEvent", (api) => api.getEvent("bahar-senligi-2027")],
  ["replaceEvent", (api) => api.replaceEvent("bahar-senligi-2027", INPUT)],
  ["deleteEvent", (api) => api.deleteEvent("bahar-senligi-2027")],
  ["mintEventTickets", (api) => api.mintEvent("bahar-senligi-2027")],
  ["listTickets", (api) => api.listTickets({ event_id: "bahar-senligi-2027", status: "unassigned" })],
  ["assignTicket", (api) => api.assignTicket(TICKET, PUBKEY)],
];

describe("createHttpApi against the contract", () => {
  it.each(CALLS)("%s hits its contract operation with the right auth", async (operationId, call) => {
    const { calls, fetch } = recorder();
    await call(createHttpApi({ fetch, getToken: () => "organizer-secret" }));
    expect(calls).toHaveLength(1);
    const [{ url, method, headers }] = calls;
    const operation = operationFor(method, url);
    expect(operation?.operationId).toBe(operationId);
    const protectedOp = Boolean(operation.security?.length);
    expect(headers.Authorization).toBe(protectedOp ? "Bearer organizer-secret" : undefined);
    if (protectedOp) expect(operation["x-roles"]).toEqual(["organizer"]);
  });

  it("sends JSON bodies and query parameters", async () => {
    const { calls, fetch } = recorder();
    const api = createHttpApi({ fetch, baseUrl: "http://127.0.0.1:8000/" });
    await api.createEvent(INPUT);
    await api.assignTicket(TICKET, PUBKEY);
    await api.listTickets({ event_id: "e 1", status: undefined });
    expect(calls[0].url).toBe("http://127.0.0.1:8000/events");
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(calls[0].body).toEqual(INPUT);
    expect(calls[1].url).toBe(`http://127.0.0.1:8000/tickets/${encodeURIComponent(TICKET)}/assign`);
    expect(calls[1].body).toEqual({ holder_pubkey: PUBKEY });
    expect(calls[2].url).toBe("http://127.0.0.1:8000/tickets?event_id=e+1");
  });

  it("sends no Authorization header without a token and reads the token on every call", async () => {
    let token = null;
    const { calls, fetch } = recorder();
    const api = createHttpApi({ fetch, getToken: () => token });
    await api.createEvent(INPUT);
    token = "new-token";
    await api.createEvent(INPUT);
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[1].headers.Authorization).toBe("Bearer new-token");
  });

  it("returns parsed bodies and null for 204", async () => {
    const event = { ...INPUT, id: "x", status: "draft", max_transfers: 3, mint_txid: null };
    const { fetch } = recorder((url, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : json(201, event)));
    const api = createHttpApi({ fetch });
    expect(await api.createEvent(INPUT)).toEqual(event);
    expect(await api.deleteEvent("x")).toBeNull();
  });
});

describe("createHttpApi errors", () => {
  const validation = {
    type: "/problems/validation",
    title: "Validation failed",
    status: 422,
    code: "validation_failed",
    errors: [{ field: "/resale_cap", code: "resale_cap_exceeds_price", message: "cap > price" }],
  };

  it("throws ApiError with the problem+json body", async () => {
    const { fetch } = recorder(() => json(422, validation, "application/problem+json"));
    const error = await createHttpApi({ fetch }).createEvent(INPUT).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(422);
    expect(error.problem.errors[0].code).toBe("resale_cap_exceeds_price");
  });

  it("calls onUnauthorized on 401 only", async () => {
    const onUnauthorized = vi.fn();
    let status = 401;
    const { fetch } = recorder(() =>
      json(status, { type: "/problems/unauthorized", title: "Unauthorized", status, code: "unauthorized" }),
    );
    const api = createHttpApi({ fetch, onUnauthorized });
    await expect(api.mintEvent("x")).rejects.toMatchObject({ status: 401 });
    status = 403;
    await expect(api.mintEvent("x")).rejects.toMatchObject({ status: 403 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("keeps the HTTP status when the error body is not JSON", async () => {
    const { fetch } = recorder(() => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }));
    const error = await createHttpApi({ fetch, retry: { attempts: 1 } }).listEvents().catch((e) => e);
    expect(error.status).toBe(502);
    expect(error.problem.code).toBe("http_502");
  });

  it("turns a failed fetch into a status 0 network problem", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const error = await createHttpApi({ fetch, retry: { attempts: 1 } }).listEvents().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.problem.code).toBe(NETWORK_PROBLEM.code);
    expect(error.problem.detail).toContain("Failed to fetch");
  });
});
