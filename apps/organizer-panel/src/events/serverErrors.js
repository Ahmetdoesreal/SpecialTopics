// Server answers -> what the organizer reads (PANEL-02).
//
// services/api checks an EventInput in two stages (API-02): JSON structure, then
// pySHACL on the event's JSON-LD (EventShape, ResaleRuleShape). Both stages report
// {field, code, message} with a JSON pointer and a stable code; the server's
// message is English and written for developers. The panel picks a Turkish text
// by (pointer, code) and falls back to the server's message for codes it does not
// know, so a new rule on the server still shows up next to the right field.
import { ApiError } from "../api/mockApi.js";
import { CURRENCIES, MAX_CAPACITY, MAX_TEXT } from "./validateEvent.js";

const REQUIRED = Object.freeze({
  "/name": "Etkinlik adı zorunludur.",
  "/starts_at": "Başlangıç zamanı zorunludur.",
  "/ends_at": "Bitiş zamanı zorunludur.",
  "/capacity": "Kapasite zorunludur.",
  "/price": "Fiyat zorunludur.",
  "/currency": "Para birimi zorunludur.",
  "/resale_cap": "Yeniden satış üst sınırı zorunludur.",
});

const BY_CODE = Object.freeze({
  too_long: () => `En çok ${MAX_TEXT} karakter olabilir.`,
  invalid_date_time: () => "Geçerli bir tarih ve saat girin.",
  ends_before_start: () => "Bitiş, başlangıçtan sonra olmalıdır.",
  out_of_range: () => `Kapasite 1 ile ${MAX_CAPACITY} arasında bir tam sayı olmalıdır.`,
  invalid_money: () => "Tutar sıfır ya da pozitif olmalı, en çok iki ondalık basamak.",
  invalid_currency: () => `Desteklenen para birimleri: ${CURRENCIES.join(", ")}.`,
  unsupported_currency: () => `Desteklenen para birimleri: ${CURRENCIES.join(", ")}.`,
  resale_cap_exceeds_price: () => "Yeniden satış üst sınırı fiyatı aşamaz.",
});

const INVALID = Object.freeze({
  "/name": `Etkinlik adı 1–${MAX_TEXT} karakter olmalıdır.`,
  "/venue": `Mekân en çok ${MAX_TEXT} karakter olabilir.`,
});

/** Turkish text for one server field error ({field, code, message}). */
export function fieldErrorMessage({ field, code, message } = {}) {
  if (code === "required" && REQUIRED[field]) return REQUIRED[field];
  if (BY_CODE[code]) return BY_CODE[code]();
  if (code === "invalid" && INVALID[field]) return INVALID[field];
  return message || "Geçersiz değer.";
}

/** problem.errors as [{pointer, code, message}] with the Turkish message. */
export function problemFieldErrors(problem) {
  return (problem?.errors ?? []).map((error) => ({
    pointer: error.field,
    code: error.code,
    message: fieldErrorMessage(error),
  }));
}

const ACCESS = Object.freeze({
  0: "Sunucuya ulaşılamadı. Tekrar deneyin.",
  401: "Organizatör anahtarı eksik ya da geçersiz. Anahtarı girip tekrar deneyin.",
  403: "Bu anahtarın yetkisi yok; organizatör anahtarı gerekir.",
  503: "Veri deposu şu an yanıt vermiyor. Biraz sonra tekrar deneyin.",
});

/** Text for failures that are about reaching the API or the token, not the request; else null. */
export function accessProblemText(error) {
  if (!(error instanceof ApiError)) return error instanceof TypeError ? ACCESS[0] : null;
  // A 503 for an assignment that was sent but not answered is about the request (PANEL-06).
  if (error.problem?.code === "chain_outcome_unknown") return null;
  return ACCESS[error.status] ?? null;
}

/**
 * A notice {tone, title, message} for a failed call that is not a 422.
 * `action` is what failed, e.g. "Etkinlik oluşturulamadı.".
 */
export function failureNotice(error, action) {
  const notice = (message) => ({ tone: "danger", title: action, message });
  if (!(error instanceof ApiError)) return notice(ACCESS[0]);
  if (ACCESS[error.status]) return notice(ACCESS[error.status]);
  switch (error.status) {
    case 404:
      return notice("Etkinlik bulunamadı; başka bir organizatör silmiş olabilir. Listeyi yenileyin.");
    case 409:
      return notice("Etkinlik artık taslak değil; mint başladıktan sonra değiştirilemez.");
    default:
      return notice(error.problem?.detail ?? error.message ?? "Beklenmeyen bir hata oluştu.");
  }
}
