// In-memory stand-in for the wallet's endpoints, shaped by contracts/openapi.yaml.
// It applies the same resale rules as services/api (API-07) so the transfer
// form can be built and tested before the wallet talks to a running server.
import { ticketBlock, transfersLeft } from "../transfers/transferRules.js";
import { ApiError } from "./walletApi.js";

const PUBKEY = /^0[23][0-9a-f]{64}$/;

const clone = (value) => structuredClone(value);

function validation(errors) {
  return new ApiError(422, {
    type: "/problems/validation",
    title: "Validation failed",
    status: 422,
    code: "validation_failed",
    errors,
  });
}

function randomUuid() {
  return globalThis.crypto.randomUUID();
}

function defaultHistory(ticket) {
  const [txid] = ticket.id.split(":");
  const entries = [{ kind: "mint", txid, outpoint: ticket.id, holder_pubkey: null, at: null, spent: ticket.outpoint !== ticket.id }];
  if (ticket.outpoint !== ticket.id) {
    entries.push({
      kind: ticket.transfer_count > 0 ? "transfer" : "assignment",
      txid: ticket.outpoint.split(":")[0],
      outpoint: ticket.outpoint,
      holder_pubkey: ticket.holder_pubkey ?? null,
      at: null,
      spent: false,
    });
  }
  return entries;
}

/**
 * `tickets`: Ticket[]; `events`: Event[]. `now` gives the request time,
 * `newId` the request id (both injectable for tests).
 */
export function createMockWalletApi({
  tickets = [],
  events = [],
  now = () => new Date(),
  newId = randomUuid,
} = {}) {
  const ticketMap = new Map(tickets.map((t) => [t.id, clone(t)]));
  const eventMap = new Map(events.map((e) => [e.id, clone(e)]));
  const requests = [];

  function notFound(what, id) {
    return new ApiError(404, {
      type: "/problems/not-found",
      title: "Not found",
      status: 404,
      code: "not_found",
      detail: `No ${what} with id ${id}`,
    });
  }

  return {
    async listTickets(holderPubkey) {
      return [...ticketMap.values()].filter((t) => t.holder_pubkey === holderPubkey).map(clone);
    },

    /** A fixture ticket may carry `history`; without one it is just its mint and assignment. */
    async getTicket(ticketId) {
      const ticket = ticketMap.get(ticketId);
      if (!ticket) throw notFound("ticket", ticketId);
      const history = ticket.history ?? defaultHistory(ticket);
      return clone({ ...ticket, history });
    },

    async getEvent(eventId) {
      const event = eventMap.get(eventId);
      if (!event) throw notFound("event", eventId);
      return clone(event);
    },

    async requestTransfer(ticketId, body) {
      const ticket = ticketMap.get(ticketId);
      if (!ticket) throw notFound("ticket", ticketId);
      const errors = [];
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw validation([{ field: "", code: "invalid_body", message: "Body must be a JSON object" }]);
      }
      for (const key of Object.keys(body)) {
        if (key !== "to_pubkey" && key !== "price") {
          errors.push({ field: `/${key}`, code: "unknown_field", message: "Unknown field" });
        }
      }
      if (typeof body.to_pubkey !== "string" || !PUBKEY.test(body.to_pubkey)) {
        errors.push({ field: "/to_pubkey", code: "invalid_pubkey", message: "to_pubkey must be a compressed key" });
      }
      if (!Number.isSafeInteger(body.price) || body.price < 0) {
        errors.push({ field: "/price", code: "invalid_money", message: "price must be a non-negative integer" });
      }
      if (errors.length > 0) throw validation(errors);

      const event = eventMap.get(ticket.event_id);
      const rules = [];
      // Every broken rule, in the server's order (state, count, price, holder).
      const state = ticketBlock(ticket, event);
      if (state && state !== "max_transfers_reached") rules.push({ field: "", code: state });
      if (transfersLeft(ticket, event) === 0) rules.push({ field: "", code: "max_transfers_reached" });
      if (body.price > event.resale_cap) rules.push({ field: "/price", code: "price_above_resale_cap" });
      else if (body.price > event.price) rules.push({ field: "/price", code: "price_above_original" });
      if (body.to_pubkey === ticket.holder_pubkey) rules.push({ field: "/to_pubkey", code: "same_holder" });
      if (rules.length > 0) {
        throw new ApiError(422, {
          type: "/problems/rule-violation",
          title: "Resale rule violated",
          status: 422,
          code: "rule_violation",
          errors: rules.map((r) => ({ ...r, message: r.code })),
        });
      }
      const pending = requests.find((r) => r.ticket_id === ticketId && r.status === "pending");
      if (pending) {
        throw new ApiError(409, {
          type: "/problems/conflict",
          title: "Conflict",
          status: 409,
          code: "transfer_pending",
          detail: `ticket ${ticketId} already has pending transfer request ${pending.id}`,
        });
      }
      const created = {
        id: newId(),
        ticket_id: ticketId,
        from_pubkey: ticket.holder_pubkey,
        to_pubkey: body.to_pubkey,
        price: body.price,
        currency: event.currency,
        status: "pending",
        transfer_number: (ticket.transfer_count ?? 0) + 1,
        created_at: now().toISOString().replace(/\.\d{3}Z$/, "Z"),
      };
      requests.push(created);
      return clone(created);
    },

    /** Mock-only: the requests made so far. */
    transferRequests() {
      return requests.map(clone);
    },
  };
}
