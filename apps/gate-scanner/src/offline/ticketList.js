// GateTicketList (contracts/schemas/gate-ticket-list.schema.json): the valid
// tickets of one event, downloaded before doors open for offline checks (GATE-08).
// Checked here field by field so a bad download never replaces a good list.

const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const OUTPOINT = /^[0-9a-f]{64}:[0-9]{1,10}$/;
const PUBKEY = /^0[23][0-9a-f]{64}$/;
const HEX = /^([0-9a-f]{2})+$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const LIST_KEYS = new Set(["event_id", "generated_at", "block_height", "tickets"]);
const TICKET_KEYS = ["ticket_id", "outpoint", "holder_pubkey", "witness_script_hex"];
const MAX_VOUT = 2 ** 32 - 1;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validOutpoint(value) {
  return typeof value === "string" && OUTPOINT.test(value) && Number(value.split(":")[1]) <= MAX_VOUT;
}

/**
 * Problems with a downloaded list, as `{ path, message }` (empty when valid).
 * Beyond the schema: the list must be for `eventId`, and ticket ids and
 * outpoints must be unique (one output can hold only one ticket).
 */
export function checkTicketList(list, eventId) {
  const problems = [];
  const add = (path, message) => problems.push({ path, message });
  if (!isObject(list)) return [{ path: "", message: "not a JSON object" }];
  for (const key of Object.keys(list)) if (!LIST_KEYS.has(key)) add(`/${key}`, "unknown field");
  if (typeof list.event_id !== "string" || !SLUG.test(list.event_id)) add("/event_id", "invalid event id");
  else if (eventId !== undefined && list.event_id !== eventId) add("/event_id", `list is for ${list.event_id}`);
  if (typeof list.generated_at !== "string" || !DATE_TIME.test(list.generated_at) || Number.isNaN(Date.parse(list.generated_at))) {
    add("/generated_at", "invalid date-time");
  }
  if (list.block_height !== undefined && !(Number.isSafeInteger(list.block_height) && list.block_height >= 0)) {
    add("/block_height", "invalid block height");
  }
  if (!Array.isArray(list.tickets)) {
    add("/tickets", "missing ticket array");
    return problems;
  }
  const ids = new Set();
  const outpoints = new Set();
  list.tickets.forEach((ticket, index) => {
    const at = `/tickets/${index}`;
    if (!isObject(ticket)) return add(at, "not an object");
    for (const key of Object.keys(ticket)) if (!TICKET_KEYS.includes(key)) add(`${at}/${key}`, "unknown field");
    if (!validOutpoint(ticket.ticket_id)) add(`${at}/ticket_id`, "invalid outpoint");
    else if (ids.has(ticket.ticket_id)) add(`${at}/ticket_id`, "duplicate ticket");
    else ids.add(ticket.ticket_id);
    if (!validOutpoint(ticket.outpoint)) add(`${at}/outpoint`, "invalid outpoint");
    else if (outpoints.has(ticket.outpoint)) add(`${at}/outpoint`, "duplicate outpoint");
    else outpoints.add(ticket.outpoint);
    if (typeof ticket.holder_pubkey !== "string" || !PUBKEY.test(ticket.holder_pubkey)) {
      add(`${at}/holder_pubkey`, "invalid public key");
    }
    if (typeof ticket.witness_script_hex !== "string" || !HEX.test(ticket.witness_script_hex)) {
      add(`${at}/witness_script_hex`, "invalid hex");
    }
    return undefined;
  });
  return problems;
}

export class TicketListError extends Error {
  constructor(problems) {
    const first = problems[0];
    super(`invalid gate ticket list: ${first.path || "(root)"} ${first.message}`);
    this.name = "TicketListError";
    this.problems = problems;
  }
}

/** Fetch and check the list for `eventId`; throws ApiError/NetworkError/TicketListError. */
export async function downloadTicketList(api, eventId) {
  const list = await api.getTicketList(eventId);
  const problems = checkTicketList(list, eventId);
  if (problems.length > 0) throw new TicketListError(problems);
  return list;
}
