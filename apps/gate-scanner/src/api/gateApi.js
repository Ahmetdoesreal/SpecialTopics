// Client for the gate endpoints of contracts/openapi.yaml (tag gate).
// In development the Vite server proxies /api to services/api (no CORS needed).

export class ApiError extends Error {
  constructor(status, problem) {
    super(problem?.detail ?? problem?.title ?? `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.problem = problem ?? null;
  }
}

export class NetworkError extends Error {
  constructor(cause) {
    super("network request failed", { cause });
    this.name = "NetworkError";
  }
}

export function createGateApi({ baseUrl = "/api", fetch = globalThis.fetch, timeoutMs = 8000 } = {}) {
  async function request(path, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, { ...init, signal: controller.signal });
    } catch (error) {
      throw new NetworkError(error);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) throw new ApiError(response.status, payload);
    return payload;
  }

  const post = (path, body) =>
    request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  const get = (path) => request(path, { headers: { Accept: "application/json" } });

  return {
    /** POST /gate/challenge -> GateChallenge (201). */
    createChallenge: ({ eventId, gateId }) =>
      post("/gate/challenge", { event_id: eventId, gate_id: gateId }),
    /** POST /gate/verify -> GateVerifyResult (200). The scanned response is sent as-is. */
    verify: (response) => post("/gate/verify", response),
    /** GET /events/{id}/gate-tickets -> GateTicketList for offline verification. */
    getTicketList: (eventId) => get(`/events/${encodeURIComponent(eventId)}/gate-tickets`),
  };
}
