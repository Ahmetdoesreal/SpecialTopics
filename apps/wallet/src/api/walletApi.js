// Read-only client for the ticket endpoints of contracts/openapi.yaml.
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

export function createWalletApi({ baseUrl = "/api", fetch = globalThis.fetch, timeoutMs = 8000 } = {}) {
  async function get(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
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

  return {
    /** GET /tickets?holder_pubkey= -> Ticket[] held by this key. */
    listTickets: (holderPubkey) => get(`/tickets?holder_pubkey=${encodeURIComponent(holderPubkey)}`),
    /** GET /events/{id} -> Event (name, venue and dates for the ticket card). */
    getEvent: (eventId) => get(`/events/${encodeURIComponent(eventId)}`),
  };
}
