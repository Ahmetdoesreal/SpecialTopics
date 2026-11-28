// The buyer's side of a transfer (WALLET-12): follow a transfer request someone
// made to this wallet's key, from "waiting for the seller" to "confirmed".
//
// The seller's wallet shows the request's id as a code and a QR
// (`campus-transfer:<id>`); the buyer pastes or scans it here. GET /transfers/{id}
// gives the status; once completed, GET /tickets/{ticket_id} says whether the
// transfer transaction is in a block (its history entry has `block_height`).
import { ApiError, NetworkError } from "../api/walletApi.js";

export const TRANSFER_QR_PREFIX = "campus-transfer:";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The code the seller shares: what the buyer's wallet reads back with parseTransferRef. */
export function transferShareText(transferId) {
  return `${TRANSFER_QR_PREFIX}${transferId}`;
}

/**
 * A transfer id from what the buyer pasted or scanned: the bare id, the QR text
 * (`campus-transfer:<id>`) or a link that carries it (`…/transfers/<id>`,
 * `?transfer=<id>`). Null for anything else, including two different ids.
 */
export function parseTransferRef(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  const found = trimmed.match(new RegExp(UUID.source, "gi")) ?? [];
  const ids = [...new Set(found.map((id) => id.toLowerCase()))];
  return ids.length === 1 ? ids[0] : null;
}

/** The stages the buyer sees, in order; `organizer` only for a flagged transfer. */
export const STAGES = Object.freeze(["seller", "organizer", "chain", "confirmed"]);

export const STAGE_LABELS = Object.freeze({
  seller: "Satıcının imzası",
  organizer: "Organizatör onayı",
  chain: "Zincire gönderildi",
  confirmed: "Blokta onaylandı",
});

/**
 * Where a transfer stands for this wallet.
 *
 * - `state`: waiting_seller, waiting_organizer, unconfirmed, confirmed, rejected,
 *   cancelled or not_for_me (the request names another key: never shown as ours);
 * - `steps`: [{ stage, status: done|current|todo|failed }] for the stepper;
 * - `done`: nothing more will change, so polling stops.
 */
export function receiveState(transfer, ticket, myPubkey) {
  if (transfer.to_pubkey !== myPubkey) {
    return { state: "not_for_me", steps: [], done: true, txid: null, blockHeight: null };
  }
  const flagged = transfer.status === "flagged" || Boolean(transfer.flagged_at);
  const stages = STAGES.filter((stage) => stage !== "organizer" || flagged);
  const entry = transfer.txid ? ticket?.history?.find((h) => h.txid === transfer.txid) : null;
  const blockHeight = entry?.block_height ?? null;

  let state;
  let current;
  switch (transfer.status) {
    case "pending":
      state = "waiting_seller";
      current = "seller";
      break;
    case "flagged":
      state = "waiting_organizer";
      current = "organizer";
      break;
    case "completed":
      state = blockHeight === null ? "unconfirmed" : "confirmed";
      current = blockHeight === null ? "confirmed" : null;
      break;
    case "rejected":
      state = "rejected";
      current = flagged ? "organizer" : "seller";
      break;
    default:
      state = "cancelled";
      current = "seller";
  }
  const failed = state === "rejected" || state === "cancelled";
  const at = current === null ? stages.length : stages.indexOf(current);
  const steps = stages.map((stage, index) => ({
    stage,
    status: index < at ? "done" : index === at ? (failed ? "failed" : "current") : "todo",
  }));
  return {
    state,
    steps,
    done: state === "confirmed" || failed,
    txid: transfer.txid ?? null,
    blockHeight,
  };
}

/** One sentence for the buyer, per state. */
export function stateText(state) {
  return {
    waiting_seller: "Satıcının devri imzalaması bekleniyor.",
    waiting_organizer: "Devir organizatör onayında. Onaylanınca zincire gönderilir.",
    unconfirmed: "Devir zincire gönderildi; blokta onaylanması bekleniyor.",
    confirmed: "Bilet sizin. Biletleriniz arasında görünür.",
    rejected: "Organizatör bu devri reddetti. Bilet satıcıda kaldı; ödeme yaptıysanız satıcıyla görüşün.",
    cancelled: "Bu devir isteği iptal edildi. Bilet satıcıda kaldı.",
    not_for_me: "Bu devir sizin anahtarınıza değil. Satıcıya doğru anahtarı verdiğinizden emin olun.",
  }[state];
}

/** Turkish text for a failed lookup; `retry` when trying again may help. */
export function receiveErrorText(error) {
  if (error instanceof NetworkError) {
    return { text: "Sunucuya ulaşılamadı. Bağlantı gelince yeniden denenecek.", retry: true };
  }
  if (error instanceof ApiError && error.status === 404) {
    return { text: "Bu kodla bir devir bulunamadı. Kodu satıcıdan yeniden isteyin.", retry: false };
  }
  if (error instanceof ApiError && error.status >= 500) {
    return { text: "Sunucu şu an yanıt veremiyor. Biraz sonra yeniden denenecek.", retry: true };
  }
  return { text: "Devir okunamadı.", retry: false };
}

/** Seconds between checks: 5, 10, 20, 40, then every 60; null once nothing will change. */
export function nextCheckMs(attempt, done) {
  if (done) return null;
  return Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt));
}

// --- The transfers this wallet follows, per key (localStorage) ----------------------------

export const INCOMING_KEY_PREFIX = "campus-tickets-wallet-incoming:";
export const MAX_FOLLOWED = 20;

export function loadFollowed(storage, pubkey) {
  try {
    const raw = storage?.getItem(INCOMING_KEY_PREFIX + pubkey);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((id) => parseTransferRef(id) === id) : [];
  } catch {
    return [];
  }
}

export function saveFollowed(storage, pubkey, ids) {
  try {
    const list = [...new Set(ids)].slice(-MAX_FOLLOWED);
    if (list.length === 0) storage?.removeItem(INCOMING_KEY_PREFIX + pubkey);
    else storage?.setItem(INCOMING_KEY_PREFIX + pubkey, JSON.stringify(list));
  } catch {
    // storage full or blocked: following still works for this visit
  }
}
