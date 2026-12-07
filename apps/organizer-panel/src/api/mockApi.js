// In-memory stand-in for services/api, shaped by contracts/openapi.yaml.
// Validates requests on its own (like the real server would) so the form's
// handling of server-side problem+json errors can be exercised before API-02.

export class ApiError extends Error {
  constructor(problem) {
    super(problem.detail ?? problem.title);
    this.name = "ApiError";
    this.status = problem.status;
    this.problem = problem;
  }
}

const EVENT_INPUT_KEYS = new Set([
  "name",
  "venue",
  "starts_at",
  "ends_at",
  "capacity",
  "price",
  "currency",
  "resale_cap",
]);
const REQUIRED = ["name", "starts_at", "ends_at", "capacity", "price", "currency", "resale_cap"];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TURKISH = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u" };

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Server-side checks for an EventInput body; returns problem+json field errors. */
export function serverValidateEvent(body) {
  const errors = [];
  const add = (field, code, message) => {
    if (!errors.some((error) => error.field === field)) errors.push({ field, code, message });
  };
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return [{ field: "", code: "invalid_body", message: "Body must be a JSON object" }];
  }
  for (const key of Object.keys(body)) {
    if (!EVENT_INPUT_KEYS.has(key)) add(`/${key}`, "unknown_field", "Unknown field");
  }
  for (const key of REQUIRED) {
    if (body[key] === undefined) add(`/${key}`, "required", "Field is required");
  }
  if (body.name !== undefined && (typeof body.name !== "string" || !body.name.length || body.name.length > 200)) {
    add("/name", "invalid", "name must be 1-200 characters");
  }
  if (body.venue !== undefined && (typeof body.venue !== "string" || body.venue.length > 200)) {
    add("/venue", "invalid", "venue must be at most 200 characters");
  }
  for (const key of ["starts_at", "ends_at"]) {
    const value = body[key];
    if (value !== undefined && (typeof value !== "string" || !DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) {
      add(`/${key}`, "invalid_date_time", `${key} must be an RFC 3339 date-time`);
    }
  }
  if (DATE_TIME.test(body.starts_at ?? "") && DATE_TIME.test(body.ends_at ?? "")) {
    if (Date.parse(body.ends_at) <= Date.parse(body.starts_at)) {
      add("/ends_at", "ends_before_start", "ends_at must be after starts_at");
    }
  }
  if (body.capacity !== undefined && !(Number.isInteger(body.capacity) && body.capacity >= 1 && body.capacity <= 300)) {
    add("/capacity", "out_of_range", "capacity must be an integer between 1 and 300");
  }
  for (const key of ["price", "resale_cap"]) {
    if (body[key] !== undefined && !isNonNegativeInteger(body[key])) {
      add(`/${key}`, "invalid_money", `${key} must be a non-negative integer in minor units`);
    }
  }
  if (body.currency !== undefined && !(typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency))) {
    add("/currency", "invalid_currency", "currency must be an ISO 4217 code");
  }
  if (isNonNegativeInteger(body.price) && isNonNegativeInteger(body.resale_cap) && body.resale_cap > body.price) {
    add("/resale_cap", "resale_cap_exceeds_price", "resale_cap must not exceed price");
  }
  return errors;
}

/** URL-safe event id from a name, matching the contract Slug pattern. */
export function slugify(name) {
  const slug = [...name]
    .map((char) => TURKISH[char] ?? char)
    .join("")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/g, "");
  return slug || "event";
}

const clone = (value) => structuredClone(value);
const wait = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

function problem(status, code, title, detail) {
  const type = status === 404 ? "/problems/not-found" : "/problems/conflict";
  return new ApiError({ type, title, status, code, detail });
}

const PUBKEY = /^0[23][0-9a-f]{64}$/;
const OUTPOINT = /^[0-9a-f]{64}:\d+$/;
const TICKET_STATUSES = new Set(["unassigned", "assigned", "used", "void"]);
const BLOCK_INTERVAL_S = 600;
const LOCK_MARGIN_BLOCKS = 288;

function validation(errors) {
  return new ApiError({
    type: "/problems/validation",
    title: "Validation failed",
    status: 422,
    code: "validation_failed",
    errors,
  });
}

function randomTxid() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Contract-shaped in-memory API. Minting is simulated: the event goes
 * draft -> minting (pending) -> minting + mint_txid (broadcast) -> minted, one
 * step every `mintStepMs`; with `mintFailure` it falls back to draft instead.
 */
/** A MintJob as the contract has it (the idempotency key stays server-side). */
function publicJob(job) {
  const copy = clone(job);
  delete copy.idempotencyKey;
  return copy;
}

export function createMockApi({
  latencyMs = 0,
  mintStepMs = 1500,
  mintFailure = false,
  tipHeight = 200_000,
  now = () => Date.now(),
} = {}) {
  const events = new Map();
  const jobs = new Map();
  const tickets = new Map(); // id -> Ticket, in mint order
  const transfers = new Map(); // id -> TransferRequest (API-08)
  const moves = new Map(); // ticket id -> ReportMove[] (DATA-10), for the transfer report
  const stamp = () => new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recordMove = (ticketId, move) => moves.set(ticketId, [...(moves.get(ticketId) ?? []), move]);

  /** Mint outputs become tickets once the mint confirms (vout = ticket number). */
  function issueTickets(event) {
    for (let vout = 0; vout < event.capacity; vout += 1) {
      const id = `${event.mint_txid}:${vout}`;
      tickets.set(id, {
        id,
        event_id: event.id,
        outpoint: id,
        status: "unassigned",
        holder_pubkey: null,
        transfer_count: 0,
        checked_in_at: null,
      });
    }
  }

  /** Same rule as services/api: the lock opens a margin after the event ends. */
  function lockHeightFor(event) {
    const seconds = Math.max(0, Date.parse(event.ends_at) / 1000 - now() / 1000);
    return tipHeight + Math.ceil(seconds / BLOCK_INTERVAL_S) + LOCK_MARGIN_BLOCKS;
  }

  function flaggedTransfer(id) {
    const transfer = transfers.get(id);
    if (!transfer) throw problem(404, "not_found", "Not found", `No transfer request with id ${id}`);
    if (transfer.status !== "flagged") {
      throw problem(409, "transfer_not_flagged", "Conflict", `transfer request ${id} is ${transfer.status}`);
    }
    return transfer;
  }

  function uniqueId(name) {
    const base = slugify(name);
    let id = base;
    for (let n = 2; events.has(id); n += 1) id = `${base}-${n}`;
    return id;
  }

  return {
    async createEvent(input) {
      await wait(latencyMs);
      const errors = serverValidateEvent(input);
      if (errors.length > 0) {
        throw new ApiError({
          type: "/problems/validation",
          title: "Validation failed",
          status: 422,
          code: "validation_failed",
          errors,
        });
      }
      const event = {
        ...clone(input),
        id: uniqueId(input.name),
        status: "draft",
        max_transfers: 3,
        mint_txid: null,
      };
      events.set(event.id, event);
      return clone(event);
    },

    async listEvents() {
      await wait(latencyMs);
      return [...events.values()]
        .sort((a, b) => a.starts_at.localeCompare(b.starts_at) || a.id.localeCompare(b.id))
        .map(clone);
    },

    async getEvent(id) {
      await wait(latencyMs);
      const event = events.get(id);
      if (!event) throw problem(404, "not_found", "Not found", `No event with id ${id}`);
      return clone(event);
    },

    /** PUT /events/{id}: replace the input fields of a draft event. */
    async replaceEvent(id, input) {
      await wait(latencyMs);
      const event = events.get(id);
      if (!event) throw problem(404, "not_found", "Not found", `No event with id ${id}`);
      const errors = serverValidateEvent(input);
      if (errors.length > 0) throw validation(errors);
      if (event.status !== "draft") {
        throw problem(409, "event_not_editable", "Conflict", `event ${id} is ${event.status}; only draft events can be changed`);
      }
      const next = {
        ...clone(input),
        id,
        status: event.status,
        max_transfers: event.max_transfers,
        mint_txid: event.mint_txid,
      };
      events.set(id, next);
      return clone(next);
    },

    /** DELETE /events/{id}: only while draft. */
    async deleteEvent(id) {
      await wait(latencyMs);
      const event = events.get(id);
      if (!event) throw problem(404, "not_found", "Not found", `No event with id ${id}`);
      if (event.status !== "draft") {
        throw problem(409, "event_not_editable", "Conflict", `event ${id} is ${event.status}; only draft events can be deleted`);
      }
      events.delete(id);
      return null;
    },

    /**
     * POST /events/{id}/mint: 202 with a MintJob; progress shows on the event.
     * The same `idempotencyKey` gets the event's job back (API-05) instead of a 409.
     */
    async mintEvent(id, { idempotencyKey } = {}) {
      await wait(latencyMs);
      const event = events.get(id);
      if (!event) throw problem(404, "not_found", "Not found", `No event with id ${id}`);
      const previous = jobs.get(id);
      if (idempotencyKey && previous?.idempotencyKey === idempotencyKey) return publicJob(previous);
      if (event.status !== "draft") {
        throw problem(409, "event_not_draft", "Conflict", `event ${id} is ${event.status}; only draft events can be minted`);
      }
      const job = { event_id: id, status: "pending", ticket_count: event.capacity, txid: null };
      jobs.set(id, Object.assign(job, idempotencyKey ? { idempotencyKey } : {}));
      event.status = "minting";
      setTimeout(() => {
        if (mintFailure) {
          job.status = "failed";
          event.status = "draft";
          return;
        }
        job.status = "broadcast";
        job.txid = randomTxid();
        event.mint_txid = job.txid;
        setTimeout(() => {
          job.status = "confirmed";
          event.status = "minted";
          issueTickets(event);
        }, mintStepMs);
      }, mintStepMs);
      return publicJob(job);
    },

    /** GET /tickets?event_id=&status= */
    async listTickets({ event_id: eventId, status, holder_pubkey: holder } = {}) {
      await wait(latencyMs);
      if (status !== undefined && !TICKET_STATUSES.has(status)) {
        throw validation([{ field: "status", code: "invalid", message: "Unknown ticket status" }]);
      }
      return [...tickets.values()]
        .filter((t) => (eventId === undefined || t.event_id === eventId) && (status === undefined || t.status === status))
        .filter((t) => holder === undefined || t.holder_pubkey === holder)
        .map(clone);
    },

    /** POST /tickets/{id}/assign: the club moves the mint output to the buyer's key. */
    async assignTicket(id, holderPubkey) {
      await wait(latencyMs);
      const ticket = OUTPOINT.test(id) ? tickets.get(id) : undefined;
      if (!ticket) throw problem(404, "not_found", "Not found", `No ticket with id ${id}`);
      if (typeof holderPubkey !== "string" || !PUBKEY.test(holderPubkey)) {
        throw validation([
          {
            field: "/holder_pubkey",
            code: "invalid_pubkey",
            message: "holder_pubkey must be a compressed secp256k1 key (66 lower-case hex)",
          },
        ]);
      }
      if (ticket.status !== "unassigned") {
        throw problem(
          409,
          "ticket_not_unassigned",
          "Conflict",
          `ticket ${id} is ${ticket.status}; only unassigned tickets can be assigned`,
        );
      }
      Object.assign(ticket, {
        outpoint: `${randomTxid()}:0`,
        holder_pubkey: holderPubkey,
        status: "assigned",
        lock_height: lockHeightFor(events.get(ticket.event_id)),
      });
      recordMove(id, {
        kind: "assignment",
        txid: ticket.outpoint.split(":")[0],
        outpoint: ticket.outpoint,
        from_pubkey: null,
        to_pubkey: holderPubkey,
        at: stamp(),
        block_height: tipHeight,
        price: events.get(ticket.event_id)?.price ?? null,
      });
      return clone(ticket);
    },

    /** POST /tickets/{id}/reissue: void a lost ticket, mint one replacement (unassigned). */
    async reissueTicket(id) {
      await wait(latencyMs);
      const ticket = OUTPOINT.test(id) ? tickets.get(id) : undefined;
      if (!ticket) throw problem(404, "not_found", "Not found", `No ticket with id ${id}`);
      if (ticket.status !== "assigned") {
        const code = { used: "ticket_used", void: "ticket_void", unassigned: "ticket_not_assigned" }[ticket.status];
        throw problem(
          409,
          code,
          "Conflict",
          `ticket ${id} is ${ticket.status}; only an assigned, unused ticket can be reissued`,
        );
      }
      const replacementTxid = randomTxid();
      const replacementId = `${replacementTxid}:0`;
      tickets.set(replacementId, {
        id: replacementId,
        event_id: ticket.event_id,
        outpoint: replacementId,
        status: "unassigned",
        holder_pubkey: null,
        transfer_count: 0,
        checked_in_at: null,
        replaces: id,
      });
      Object.assign(ticket, { status: "void", replaced_by: replacementId });
      return {
        voided_outpoint: ticket.outpoint,
        replacement_txid: replacementTxid,
        replacement_vout: 0,
        voided: clone(ticket),
        replacement: clone(tickets.get(replacementId)),
      };
    },

    /** GET /reports/events/{id}/transfers: each ticket of the event with its moves (DATA-10). */
    async getTransferReport(eventId) {
      await wait(latencyMs);
      if (!events.has(eventId)) throw problem(404, "not_found", "Not found", `No event with id ${eventId}`);
      const listed = [...tickets.values()]
        .filter((t) => t.event_id === eventId)
        .map((t) => ({
          ticket_id: t.id,
          holder_pubkey: t.holder_pubkey,
          transfer_count: t.transfer_count ?? 0,
          moves: clone(moves.get(t.id) ?? []),
        }));
      return {
        generated_at: stamp(),
        event_id: eventId,
        transferred: listed.filter((t) => t.transfer_count > 0).length,
        transfers: listed.reduce((sum, t) => sum + t.transfer_count, 0),
        tickets: listed,
      };
    },

    async listTransfers({ status } = {}) {
      await wait(latencyMs);
      return {
        items: [...transfers.values()]
          .filter((t) => status === undefined || t.status === status)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map(clone),
      };
    },

    async approveTransfer(id) {
      await wait(latencyMs);
      const transfer = flaggedTransfer(id);
      const ticket = tickets.get(transfer.ticket_id);
      if (ticket) {
        Object.assign(ticket, {
          holder_pubkey: transfer.to_pubkey,
          outpoint: `${transfer.txid}:0`,
          transfer_count: (ticket.transfer_count ?? 0) + 1,
        });
        recordMove(ticket.id, {
          kind: "transfer",
          txid: transfer.txid,
          outpoint: ticket.outpoint,
          from_pubkey: transfer.from_pubkey,
          to_pubkey: transfer.to_pubkey,
          at: stamp(),
          block_height: tipHeight,
          price: transfer.price,
        });
      }
      const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      Object.assign(transfer, { status: "completed", completed_at: at, decided_at: at });
      return clone(transfer);
    },

    async rejectTransfer(id) {
      await wait(latencyMs);
      const transfer = flaggedTransfer(id);
      const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
      Object.assign(transfer, { status: "rejected", decided_at: at });
      return clone(transfer);
    },

    /**
     * GET /chain/status as the API's MockChain answers it: one node, no peers, a
     * block every ten minutes. Each mint adds a block, so the strip moves.
     */
    async getChainStatus() {
      await wait(latencyMs);
      const height = 100 + [...jobs.values()].filter((job) => job.txid).length;
      const blocks = [];
      for (let h = height; h > Math.max(height - 8, -1); h -= 1) {
        blocks.push({ height: h, hash: h.toString(16).padStart(64, "0"), time: 1_700_000_000 + h * 600, tx_count: 1 });
      }
      const chain_tips = [{ height, hash: blocks[0].hash, branch_length: 0, status: "active" }];
      return { network: "mock", node: "mock", height, tip: blocks[0].hash, peers: 0, mempool: 0, blocks, chain_tips };
    },

    /** Mock-only: put a transfer request in (e.g. a flagged one for the review card). */
    addTransfer(transfer) {
      transfers.set(transfer.id, clone(transfer));
      return clone(transfer);
    },

    /** Mock-only inspection helper (not in the contract). */
    mintJob(id) {
      return jobs.has(id) ? publicJob(jobs.get(id)) : null;
    },
  };
}
