// In-memory stand-in for the wallet's endpoints, shaped by contracts/openapi.yaml.
// It applies the same resale rules as services/api (API-07) so the transfer
// form can be built and tested before the wallet talks to a running server.
import { souvenirSpendProblem } from "../souvenir/souvenirTx.js";
import { TICKET_VALUE_SAT, buildTransferPsbt, holderSignatureValid, ticketWitnessScript } from "../transfers/transferPsbt.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Transaction } from "bitcoinjs-lib";
import { ticketBlock, transfersLeft } from "../transfers/transferRules.js";
import { ApiError } from "./walletApi.js";

const PUBKEY = /^0[23][0-9a-f]{64}$/;
// The mock club key (secp256k1 generator) and the lock height of fixture tickets without one.
export const MOCK_CLUB_PUBKEY = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
export const MOCK_LOCK_HEIGHT = 250_000;
const OPEN = ["pending", "flagged"];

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

/** A ticket's history after a transfer to `toPubkey` in `txid` (unconfirmed: no block_height). */
function movedHistory(ticket, txid, toPubkey) {
  const before = (ticket.history ?? defaultHistory(ticket)).map((h) => ({ ...h, spent: true }));
  return [...before, { kind: "transfer", txid, outpoint: `${txid}:0`, holder_pubkey: toPubkey, at: null, spent: false }];
}

/**
 * `tickets`: Ticket[]; `events`: Event[]. `now` gives the request time,
 * `newId` the request id (both injectable for tests). `flagTransfer(request)`
 * returns API-08 flags ([{code, message}]) for a transfer to hold for an organizer.
 * `tipHeight()` is the chain tip the souvenir endpoints (WALLET-14) see.
 */
export function createMockWalletApi({
  tickets = [],
  events = [],
  now = () => new Date(),
  newId = randomUuid,
  flagTransfer = () => [],
  tipHeight = () => MOCK_LOCK_HEIGHT - 10,
} = {}) {
  const ticketMap = new Map(tickets.map((t) => [t.id, clone(t)]));
  const eventMap = new Map(events.map((e) => [e.id, clone(e)]));
  const requests = [];
  const stamp = () => now().toISOString().replace(/\.\d{3}Z$/, "Z");

  function conflict(code, detail) {
    return new ApiError(409, { type: "/problems/conflict", title: "Conflict", status: 409, code, detail });
  }

  function souvenirTicket(ticketId) {
    const ticket = ticketMap.get(ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    if (ticket.status === "void") throw conflict("ticket_void", `ticket ${ticketId} is void`);
    if (!ticket.holder_pubkey) throw conflict("ticket_not_assigned", `ticket ${ticketId} has no holder`);
    return ticket;
  }

  function souvenirStatus(ticketId) {
    const ticket = souvenirTicket(ticketId);
    const lock = ticket.lock_height ?? MOCK_LOCK_HEIGHT;
    const tip = tipHeight();
    return {
      ticket_id: ticket.id,
      outpoint: ticket.outpoint,
      holder_pubkey: ticket.holder_pubkey,
      lock_height: lock,
      tip_height: tip,
      blocks_left: Math.max(0, lock - tip),
      open: tip >= lock,
      witness_script_hex: bytesToHex(ticketWitnessScript(ticket.holder_pubkey, MOCK_CLUB_PUBKEY, lock)),
      value_sat: TICKET_VALUE_SAT,
      released_txid: ticket.released_txid ?? null,
    };
  }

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
      const pending = requests.find((r) => r.ticket_id === ticketId && OPEN.includes(r.status));
      if (pending) {
        throw new ApiError(409, {
          type: "/problems/conflict",
          title: "Conflict",
          status: 409,
          code: "transfer_pending",
          detail: `ticket ${ticketId} already has pending transfer request ${pending.id}`,
        });
      }
      const move = buildTransferPsbt({
        outpoint: ticket.outpoint,
        holder: ticket.holder_pubkey,
        club: MOCK_CLUB_PUBKEY,
        lockHeight: ticket.lock_height ?? MOCK_LOCK_HEIGHT,
        to: body.to_pubkey,
      });
      const created = {
        id: newId(),
        ticket_id: ticketId,
        from_pubkey: ticket.holder_pubkey,
        to_pubkey: body.to_pubkey,
        price: body.price,
        currency: event.currency,
        status: "pending",
        transfer_number: (ticket.transfer_count ?? 0) + 1,
        created_at: stamp(),
        psbt: move.psbt,
        txid: move.txid,
      };
      requests.push(created);
      return clone(created);
    },

    /** WALLET-14, checks as services/api tickets/souvenir.py does. */
    async getSouvenir(ticketId) {
      return souvenirStatus(ticketId);
    },

    async releaseSouvenir(ticketId, txHex) {
      const status = souvenirStatus(ticketId);
      if (status.released_txid) throw conflict("already_released", `ticket ${ticketId} was already released`);
      if (!status.open) throw conflict("lock_not_open", `${status.blocks_left} blocks from now`);
      const problem = souvenirSpendProblem(txHex, {
        outpoint: status.outpoint,
        witnessScriptHex: status.witness_script_hex,
        lockHeight: status.lock_height,
        tipHeight: status.tip_height,
        holderPubkey: status.holder_pubkey,
      });
      if (problem) {
        throw new ApiError(422, {
          type: "/problems/validation",
          title: "The transaction is not this ticket's souvenir spend",
          status: 422,
          code: "invalid_tx",
          errors: [{ field: "/tx_hex", code: problem, message: problem }],
        });
      }
      const txid = Transaction.fromHex(txHex).getId();
      const ticket = ticketMap.get(ticketId);
      Object.assign(ticket, { released_txid: txid, released_at: stamp() });
      return clone(ticket);
    },

    async getTransfer(transferId) {
      const found = requests.find((r) => r.id === transferId);
      if (!found) throw notFound("transfer request", transferId);
      return clone(found);
    },

    /** Checks the holder's signature like services/api (API-08), then completes or flags. */
    async submitTransferPsbt(transferId, psbt) {
      const found = requests.find((r) => r.id === transferId);
      if (!found) throw notFound("transfer request", transferId);
      if (found.status !== "pending") {
        throw new ApiError(409, {
          type: "/problems/conflict",
          title: "Conflict",
          status: 409,
          code: "transfer_not_pending",
          detail: `transfer request ${transferId} is ${found.status}`,
        });
      }
      const ticket = ticketMap.get(found.ticket_id);
      if (typeof psbt !== "string" || !holderSignatureValid(psbt, ticket.outpoint, found.from_pubkey)) {
        throw new ApiError(422, {
          type: "/problems/invalid-psbt",
          title: "The signed PSBT is not acceptable",
          status: 422,
          code: "invalid_psbt",
          errors: [{ field: "/psbt", code: "bad_holder_signature", message: "bad_holder_signature" }],
        });
      }
      const flags = flagTransfer(clone(found)) ?? [];
      if (flags.length > 0) {
        Object.assign(found, { status: "flagged", flags, flagged_at: stamp() });
        return clone(found);
      }
      ticketMap.set(ticket.id, {
        ...ticket,
        history: movedHistory(ticket, found.txid, found.to_pubkey),
        holder_pubkey: found.to_pubkey,
        outpoint: `${found.txid}:0`,
        transfer_count: (ticket.transfer_count ?? 0) + 1,
      });
      Object.assign(found, { status: "completed", completed_at: stamp() });
      return clone(found);
    },

    /** Mock-only: the requests made so far. */
    transferRequests() {
      return requests.map(clone);
    },

    /** Mock-only: a block now holds `txid`; its history entries get `block_height` (WALLET-12). */
    confirm(txid, blockHeight) {
      for (const ticket of ticketMap.values()) {
        const history = ticket.history ?? defaultHistory(ticket);
        if (history.some((h) => h.txid === txid)) {
          ticket.history = history.map((h) => (h.txid === txid ? { ...h, block_height: blockHeight } : h));
        }
      }
    },

    /** Mock-only: an organizer approves or rejects a flagged transfer (API-08's decision). */
    decide(transferId, approve) {
      const found = requests.find((r) => r.id === transferId);
      if (!found || found.status !== "flagged") throw new Error(`${transferId} is not flagged`);
      if (!approve) {
        Object.assign(found, { status: "rejected", decided_at: stamp() });
        return clone(found);
      }
      const ticket = ticketMap.get(found.ticket_id);
      ticketMap.set(ticket.id, {
        ...ticket,
        history: movedHistory(ticket, found.txid, found.to_pubkey),
        holder_pubkey: found.to_pubkey,
        outpoint: `${found.txid}:0`,
        transfer_count: (ticket.transfer_count ?? 0) + 1,
      });
      Object.assign(found, { status: "completed", completed_at: stamp(), decided_at: stamp() });
      return clone(found);
    },
  };
}
