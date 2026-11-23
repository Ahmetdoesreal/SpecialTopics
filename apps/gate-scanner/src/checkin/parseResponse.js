// First look at a scanned wallet QR before it goes to /gate/verify.

/**
 * {ok: true, response} or {ok: false, reason} with reason one of
 * "not_json", "not_response" or "other_challenge" (signed for another nonce,
 * e.g. an old screen; `nonce` says which, see challengeHistory.js). Full checks
 * are the server's (/gate/verify).
 */
export function parseGateResponse(text, challenge) {
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return { ok: false, reason: "not_response" };
  }
  if (response.type !== "gate-response" || typeof response.ticket_id !== "string") {
    return { ok: false, reason: "not_response" };
  }
  if (challenge && response.nonce !== challenge.nonce) {
    return { ok: false, reason: "other_challenge", nonce: response.nonce, ticketId: response.ticket_id };
  }
  return { ok: true, response };
}

export const REASON_TEXT = Object.freeze({
  unsupported_version: "Cüzdan uygulaması bu kapıyla uyumlu değil; güncelleyin.",
  malformed: "Yanıt bozuk ya da eksik okundu; tekrar okutun.",
  challenge_expired: "Süre doldu. Ekrandaki yeni QR'ı okutun.",
  unknown_nonce: "Bu yanıt bu kapının QR'ı için değil.",
  nonce_reused: "Bu yanıt zaten kullanıldı. Yeni QR'ı okutun.",
  not_holder: "Bilet bu cüzdana ait değil.",
  bad_signature: "İmza geçersiz.",
  already_used: "Bu bilet daha önce kullanıldı.",
  ticket_void: "Bilet iptal edilmiş.",
  not_json: "Bu bir bilet QR'ı değil.",
  not_response: "Bu bir bilet yanıtı değil.",
  other_challenge: "Yanıt eski bir QR için. Ekrandaki güncel QR'ı okutun.",
});

export function formatTime(iso) {
  return new Date(iso).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
}
