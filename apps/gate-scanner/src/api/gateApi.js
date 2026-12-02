// Client for the gate endpoints of contracts/openapi.yaml (tag gate).
// In development the Vite server proxies /api to services/api (no CORS needed).
//
// Every gate operation needs the device's bearer token (x-roles: gate, GATE-05).
// `getToken()` is read on each call, so a token entered in the settings is used
// at once; `onUnauthorized(error)` hears 401 (missing/wrong token) and 403
// (token of another gate or role).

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

export function createGateApi({
  baseUrl = "/api",
  fetch = globalThis.fetch,
  timeoutMs = 8000,
  getToken = () => null,
  onUnauthorized,
} = {}) {
  async function request(path, init) {
    const token = getToken?.();
    const headers = { ...init.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, { ...init, headers, signal: controller.signal });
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
    if (!response.ok) {
      const error = new ApiError(response.status, payload);
      if (response.status === 401 || response.status === 403) onUnauthorized?.(error);
      throw error;
    }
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
    /** POST /gate/sync -> GateSyncResult (200): offline entries, one result per entry (GATE-09). */
    syncCheckins: ({ eventId, gateId, entries }) =>
      post("/gate/sync", { event_id: eventId, gate_id: gateId, entries }),
    /** GET /events/{id}/gate-tickets -> GateTicketList for offline verification. */
    getTicketList: (eventId) => get(`/events/${encodeURIComponent(eventId)}/gate-tickets`),
  };
}
