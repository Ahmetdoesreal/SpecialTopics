// Client for the ticket endpoints of contracts/openapi.yaml.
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
  async function request(path, { method = "GET", body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      const init = { headers, signal: controller.signal };
      if (method !== "GET") init.method = method; // GETs stay exactly as before
      if (body !== undefined) init.body = JSON.stringify(body);
      response = await fetch(`${baseUrl}${path}`, init);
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

  const get = (path) => request(path);

  return {
    /** GET /tickets?holder_pubkey= -> Ticket[] held by this key. */
    listTickets: (holderPubkey) => get(`/tickets?holder_pubkey=${encodeURIComponent(holderPubkey)}`),
    /** GET /tickets/{id} -> Ticket with `history` (mint, assignment, transfers; WALLET-05). */
    getTicket: (ticketId) => get(`/tickets/${encodeURIComponent(ticketId)}`),
    /** GET /events/{id} -> Event (name, venue and dates for the ticket card). */
    getEvent: (eventId) => get(`/events/${encodeURIComponent(eventId)}`),
    /** POST /tickets/{id}/transfers -> TransferRequest (201), or 422 rule_violation / 409. */
    requestTransfer: (ticketId, { to_pubkey, price }) =>
      request(`/tickets/${encodeURIComponent(ticketId)}/transfers`, {
        method: "POST",
        body: { to_pubkey, price },
      }),
    /** GET /transfers/{id} -> TransferRequest (status pending/flagged/completed/rejected). */
    getTransfer: (transferId) => get(`/transfers/${encodeURIComponent(transferId)}`),
    /**
     * POST /transfers/{id}/psbt with the holder-signed PSBT (WALLET-11) ->
     * TransferRequest: 200 completed (broadcast) or 202 flagged (waits for an organizer);
     * 422 invalid_psbt / rule_violation, 409 transfer_not_pending / ticket_changed.
     */
    submitTransferPsbt: (transferId, psbt) =>
      request(`/transfers/${encodeURIComponent(transferId)}/psbt`, { method: "POST", body: { psbt } }),
    /** GET /tickets/{id}/souvenir -> SouvenirStatus: lock height, tip, script (WALLET-14). */
    getSouvenir: (ticketId) => get(`/tickets/${encodeURIComponent(ticketId)}/souvenir`),
    /**
     * POST /tickets/{id}/souvenir with the signed holder-only spend -> Ticket with
     * released_txid; 409 lock_not_open / already_released / output_spent, 422 invalid_tx.
     */
    releaseSouvenir: (ticketId, txHex) =>
      request(`/tickets/${encodeURIComponent(ticketId)}/souvenir`, { method: "POST", body: { tx_hex: txHex } }),
  };
}
