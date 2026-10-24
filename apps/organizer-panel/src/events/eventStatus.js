// Event lifecycle from contracts/openapi.yaml (Event.status) as the panel shows it.

export const EVENT_STATUSES = Object.freeze(["draft", "minting", "minted", "finished"]);

export const STATUS_LABELS = Object.freeze({
  draft: "Taslak",
  minting: "Mint ediliyor",
  minted: "Biletler hazır",
  finished: "Bitti",
});

/** What the organizer can do next, shown under the badge. */
export const STATUS_HINTS = Object.freeze({
  draft: "Düzenlenebilir; biletler henüz yok.",
  minting: "Bilet çıktıları zincire yazılıyor.",
  minted: "Biletler alıcılara atanabilir.",
  finished: "Etkinlik sona erdi.",
});

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? status;
}

const DATE = new Intl.DateTimeFormat("tr-TR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Istanbul",
});
const TIME = new Intl.DateTimeFormat("tr-TR", { timeStyle: "short", timeZone: "Europe/Istanbul" });
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" });

/** "14 May 2027 18:00 – 23:00", or both full dates when the event spans days. */
export function formatEventRange(startsAt, endsAt) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  const sameDay = DAY.format(start) === DAY.format(end);
  return `${DATE.format(start)} – ${sameDay ? TIME.format(end) : DATE.format(end)}`;
}

/** Number of events per status, every status present (for the filter). */
export function countByStatus(events) {
  const counts = Object.fromEntries(EVENT_STATUSES.map((status) => [status, 0]));
  for (const event of events) if (event.status in counts) counts[event.status] += 1;
  return counts;
}
