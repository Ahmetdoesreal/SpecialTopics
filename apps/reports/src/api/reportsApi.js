// Client for the /reports/* endpoints of contracts/openapi.yaml (API-14).
// Every report needs the organizer token (x-roles: [organizer]). In development
// the Vite server proxies /api to services/api (no CORS needed).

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

export const REPORT_TIME_ZONE = "Europe/Istanbul";

export function createReportsApi({
  baseUrl = "/api",
  fetch = globalThis.fetch,
  timeoutMs = 10000,
  getToken = () => null,
} = {}) {
  async function get(path) {
    const headers = { Accept: "application/json" };
    const token = getToken?.();
    if (token) headers.Authorization = `Bearer ${token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, { headers, signal: controller.signal });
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

  const event = (id) => `/reports/events/${encodeURIComponent(id)}`;
  return {
    /** GET /reports/summary -> ReportSummary (events with counts, check-ins per UTC hour). */
    getSummary: () => get("/reports/summary"),
    /** GET /reports/events/{id}?tz= -> EventReport (hourly entries per gate, local hours). */
    getEventReport: (eventId, { tz = REPORT_TIME_ZONE } = {}) =>
      get(`${event(eventId)}?tz=${encodeURIComponent(tz)}`),
    /** GET /reports/events/{id}/transfers -> TransferReport. */
    getTransferReport: (eventId) => get(`${event(eventId)}/transfers`),
  };
}
