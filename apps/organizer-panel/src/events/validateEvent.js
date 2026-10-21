// Client-side validation for the event form. Mirrors contracts/openapi.yaml
// (EventInput) and the resale rule (cap <= price). Error keys are JSON pointers
// into the request body, the same as problem+json field errors from the API.

import { parseMoney } from "./money.js";

export const CURRENCIES = Object.freeze(["TRY", "EUR", "USD"]);
export const MAX_CAPACITY = 300;
export const MAX_TEXT = 200;

export const EMPTY_EVENT_FORM = Object.freeze({
  name: "",
  venue: "",
  startsAt: "",
  endsAt: "",
  capacity: "",
  price: "",
  currency: "TRY",
  resaleCap: "",
});

/** Form field name for each request-body JSON pointer. */
export const FIELD_BY_POINTER = Object.freeze({
  "/name": "name",
  "/venue": "venue",
  "/starts_at": "startsAt",
  "/ends_at": "endsAt",
  "/capacity": "capacity",
  "/price": "price",
  "/currency": "currency",
  "/resale_cap": "resaleCap",
});

/** "2027-05-14T18:00" (datetime-local, local time) -> "2027-05-14T15:00:00Z" or null. */
export function localDateTimeToIso(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Validate raw form values (strings). Returns { payload, errors }: payload is an
 * EventInput when errors is empty; errors maps JSON pointer -> { code, message }.
 */
export function validateEventForm(values) {
  const errors = {};
  const fail = (pointer, code, message) => {
    if (!errors[pointer]) errors[pointer] = { code, message };
  };

  const name = (values.name ?? "").trim();
  if (!name) fail("/name", "required", "Etkinlik adı zorunludur.");
  else if (name.length > MAX_TEXT) fail("/name", "too_long", `En çok ${MAX_TEXT} karakter olabilir.`);

  const venue = (values.venue ?? "").trim();
  if (venue.length > MAX_TEXT) fail("/venue", "too_long", `En çok ${MAX_TEXT} karakter olabilir.`);

  const startsAt = localDateTimeToIso(values.startsAt);
  if (!startsAt) fail("/starts_at", "required", "Başlangıç zamanı zorunludur.");
  const endsAt = localDateTimeToIso(values.endsAt);
  if (!endsAt) fail("/ends_at", "required", "Bitiş zamanı zorunludur.");
  else if (startsAt && endsAt <= startsAt) {
    fail("/ends_at", "ends_before_start", "Bitiş, başlangıçtan sonra olmalıdır.");
  }

  const capacityText = (values.capacity ?? "").trim();
  const capacity = /^\d+$/.test(capacityText) ? Number(capacityText) : null;
  if (capacityText === "") fail("/capacity", "required", "Kapasite zorunludur.");
  else if (capacity === null || capacity < 1 || capacity > MAX_CAPACITY) {
    fail("/capacity", "out_of_range", `Kapasite 1 ile ${MAX_CAPACITY} arasında bir tam sayı olmalıdır.`);
  }

  const price = parseMoney(values.price ?? "");
  if ((values.price ?? "").trim() === "") fail("/price", "required", "Fiyat zorunludur.");
  else if (price === null) fail("/price", "invalid_money", "Geçerli bir tutar girin (ör. 250 veya 250,50).");

  const currency = values.currency ?? "";
  if (!CURRENCIES.includes(currency)) fail("/currency", "unsupported_currency", "Para birimi seçin.");

  const resaleCap = parseMoney(values.resaleCap ?? "");
  if ((values.resaleCap ?? "").trim() === "") {
    fail("/resale_cap", "required", "Yeniden satış üst sınırı zorunludur.");
  } else if (resaleCap === null) {
    fail("/resale_cap", "invalid_money", "Geçerli bir tutar girin (ör. 250 veya 250,50).");
  } else if (price !== null && resaleCap > price) {
    fail("/resale_cap", "resale_cap_exceeds_price", "Yeniden satış üst sınırı fiyatı aşamaz.");
  }

  if (Object.keys(errors).length > 0) return { payload: null, errors };

  const payload = {
    name,
    starts_at: startsAt,
    ends_at: endsAt,
    capacity,
    price,
    currency,
    resale_cap: resaleCap,
  };
  if (venue) payload.venue = venue;
  return { payload, errors };
}
