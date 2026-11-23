// Client for services/api (PANEL-02). Same method surface as createMockApi, so
// the panel's components work with either. Requests that the contract marks with
// x-roles: [organizer] carry "Authorization: Bearer <organizer token>"; every
// non-2xx answer becomes an ApiError with the problem+json body.
import { ApiError } from "./mockApi.js";

/** Problem for a request that never got an HTTP answer (offline, CORS, DNS). */
export const NETWORK_PROBLEM = Object.freeze({
  type: "/problems/network",
  title: "API unreachable",
  status: 0,
  code: "network_error",
});

async function readProblem(response) {
  const fallback = {
    type: "about:blank",
    title: response.statusText || `HTTP ${response.status}`,
    status: response.status,
    code: `http_${response.status}`,
  };
  try {
    const body = await response.json();
    return body && typeof body === "object" ? { ...fallback, ...body, status: response.status } : fallback;
  } catch {
    return fallback;
  }
}

const query = (params) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : "";
};

/**
 * `baseUrl`: where services/api is mounted ("/api" behind the Vite dev proxy).
 * `getToken()`: the organizer token, read on every call so a newly entered token
 * is used at once. `onUnauthorized(error)`: called on 401 (missing or wrong token).
 */
export function createHttpApi({
  baseUrl = "/api",
  getToken = () => null,
  onUnauthorized,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  const root = baseUrl.replace(/\/+$/, "");

  async function request(method, path, { body, auth = false, extraHeaders = {} } = {}) {
    const headers = { Accept: "application/json, application/problem+json", ...extraHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) {
      const token = getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (cause) {
      const error = new ApiError({ ...NETWORK_PROBLEM, detail: String(cause?.message ?? cause) });
      error.cause = cause;
      throw error;
    }
    if (!response.ok) {
      const error = new ApiError(await readProblem(response));
      if (response.status === 401) onUnauthorized?.(error);
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  const id = (value) => encodeURIComponent(value);

  return {
    createEvent: (input) => request("POST", "/events", { body: input, auth: true }),
    listEvents: () => request("GET", "/events"),
    getEvent: (eventId) => request("GET", `/events/${id(eventId)}`),
    replaceEvent: (eventId, input) => request("PUT", `/events/${id(eventId)}`, { body: input, auth: true }),
    deleteEvent: (eventId) => request("DELETE", `/events/${id(eventId)}`, { auth: true }),
    /**
     * POST /events/{id}/mint (API-05). With `idempotencyKey` a repeated call (lost
     * response, "check again") gets the same job back instead of a 409, and a mint
     * whose transaction is broadcast but unconfirmed is resumed, never minted twice.
     */
    mintEvent: (eventId, { idempotencyKey } = {}) =>
      request("POST", `/events/${id(eventId)}/mint`, {
        auth: true,
        extraHeaders: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
      }),
    listTickets: ({ event_id: eventId, status } = {}) =>
      request("GET", `/tickets${query({ event_id: eventId, status })}`),
    assignTicket: (ticketId, holderPubkey) =>
      request("POST", `/tickets/${id(ticketId)}/assign`, {
        body: { holder_pubkey: holderPubkey },
        auth: true,
      }),
    /**
     * POST /tickets/{id}/reissue (API-05, organizer): void a lost ticket and mint a
     * replacement -> TicketReissue {voided_outpoint, replacement_txid, replacement_vout,
     * voided, replacement}. 409: ticket_not_assigned, ticket_used, ticket_void, output_spent.
     */
    reissueTicket: (ticketId) => request("POST", `/tickets/${id(ticketId)}/reissue`, { auth: true }),
    /** GET /transfers?status= (API-08, organizer) -> { items: TransferRequest[] }. */
    listTransfers: ({ status } = {}) => request("GET", `/transfers${query({ status })}`, { auth: true }),
    /** POST /transfers/{id}/approve: co-sign and broadcast a flagged transfer. */
    approveTransfer: (transferId) => request("POST", `/transfers/${id(transferId)}/approve`, { auth: true }),
    /** POST /transfers/{id}/reject: the ticket stays with its holder. */
    rejectTransfer: (transferId) => request("POST", `/transfers/${id(transferId)}/reject`, { auth: true }),
  };
}
