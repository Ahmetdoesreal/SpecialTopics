// Client for services/api (PANEL-02). Same method surface as createMockApi, so
// the panel's components work with either. Requests that the contract marks with
// x-roles: [organizer] carry "Authorization: Bearer <organizer token>"; every
// non-2xx answer becomes an ApiError with the problem+json body.
import { ApiError } from "./mockApi.js";
import { parseRetryAfter, withRetry } from "./retry.js";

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
  // PANEL-06: keep the wait the API asked for (503 store_unavailable, chain_outcome_unknown).
  const retryAfter = parseRetryAfter(response.headers?.get?.("Retry-After"));
  if (retryAfter !== null) fallback.retry_after_ms = retryAfter;
  try {
    const body = await response.json();
    return body && typeof body === "object"
      ? { ...fallback, ...body, status: response.status, retry_after_ms: fallback.retry_after_ms }
      : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The query of a `Link: <?...>; rel="next"` header (API-03 paging), or null on the
 * last page. The API sends a query-only reference, so the next page is the same
 * path with this query.
 */
export function nextPageQuery(link) {
  const found = /<\?([^>]*)>\s*;\s*rel="next"/.exec(link ?? "");
  return found ? found[1] : null;
}

/** Stop following next links after this many pages (a server bug must not loop forever). */
export const MAX_PAGES = 100;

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
 * `retry`: how reads (GET) are repeated after a transient failure (PANEL-06):
 * `{ attempts, baseMs, maxMs, sleep }`; `{ attempts: 1 }` turns it off. Writes are
 * never repeated here: the caller decides (see retry.js).
 */
export function createHttpApi({
  baseUrl = "/api",
  getToken = () => null,
  onUnauthorized,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  retry = {},
} = {}) {
  const root = baseUrl.replace(/\/+$/, "");

  function send(method, path, options) {
    if (method !== "GET") return sendOnce(method, path, options);
    return withRetry(() => sendOnce(method, path, options), retry);
  }

  async function sendOnce(method, path, { body, auth = false, extraHeaders = {} } = {}) {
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
    return response;
  }

  async function request(method, path, options) {
    const response = await send(method, path, options);
    if (response.status === 204) return null;
    return response.json();
  }

  /**
   * Every page of a list operation (API-03): follows `Link: rel="next"` and joins
   * the items. `key` names the list in an object body (`{ items }` for transfers).
   */
  async function requestAll(path, { auth = false, key = null } = {}) {
    const bare = path.split("?")[0];
    const items = [];
    let next = path;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await send("GET", next, { auth });
      const body = await response.json();
      const list = key ? body?.[key] : body;
      if (!Array.isArray(list)) return body; // not a list: hand it on unchanged
      items.push(...list);
      const nextQuery = nextPageQuery(response.headers?.get?.("Link"));
      if (nextQuery === null) return key ? { ...body, [key]: items } : items;
      next = `${bare}?${nextQuery}`;
    }
    throw new ApiError({
      type: "/problems/too-many-pages",
      title: "Too many pages",
      status: 0,
      code: "too_many_pages",
      detail: `${bare} has more than ${MAX_PAGES} pages`,
    });
  }

  const id = (value) => encodeURIComponent(value);

  return {
    createEvent: (input) => request("POST", "/events", { body: input, auth: true }),
    listEvents: () => requestAll("/events"),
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
    listTickets: ({ event_id: eventId, status, holder_pubkey: holder } = {}) =>
      requestAll(`/tickets${query({ event_id: eventId, status, holder_pubkey: holder })}`),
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
    /** GET /transfers?status= (API-08, organizer) -> { items: TransferRequest[] }, every page. */
    /** GET /reports/events/{id}/transfers (DATA-10, organizer): every ticket's moves, for the transaction history (PANEL-15). */
    /** GET /chain/status (API-15, public): the API node's network, tip, peers, mempool and last blocks. */
    getChainStatus: () => request("GET", "/chain/status"),
    getTransferReport: (eventId) => request("GET", `/reports/events/${id(eventId)}/transfers`, { auth: true }),
    listTransfers: ({ status } = {}) => requestAll(`/transfers${query({ status })}`, { auth: true, key: "items" }),
    /** POST /transfers/{id}/approve: co-sign and broadcast a flagged transfer. */
    approveTransfer: (transferId) => request("POST", `/transfers/${id(transferId)}/approve`, { auth: true }),
    /** POST /transfers/{id}/reject: the ticket stays with its holder. */
    rejectTransfer: (transferId) => request("POST", `/transfers/${id(transferId)}/reject`, { auth: true }),
  };
}
