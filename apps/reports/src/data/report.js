/**
 * Pure helpers over a report payload (see `sample.js` for the shape).
 * They never mutate their input.
 */

export const METRICS = Object.freeze(["minted", "transferred", "used"]);

export const METRIC_LABELS = Object.freeze({
  minted: "Üretilen",
  transferred: "Transfer edilen",
  used: "Kullanılan",
});

const TIME_ZONE = "Europe/Istanbul";

/** Events in date order, oldest first. */
export function eventsByDate(report) {
  return [...report.events].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
}

/** An event counts as past once it has started. */
export function isPast(event, now) {
  return Date.parse(event.starts_at) <= now;
}

/**
 * Totals over all events. The attendance rate only counts events that have
 * started: a future event's unused tickets are not no-shows.
 */
export function totals(report, now) {
  const sum = (rows, key) => rows.reduce((acc, row) => acc + row[key], 0);
  const past = report.events.filter((event) => isPast(event, now));
  const pastMinted = sum(past, "minted");
  return {
    events: report.events.length,
    minted: sum(report.events, "minted"),
    transferred: sum(report.events, "transferred"),
    used: sum(report.events, "used"),
    attendance: pastMinted === 0 ? null : sum(past, "used") / pastMinted,
  };
}

/** Hourly check-ins for one event, in time order. */
export function checkinsFor(report, eventId) {
  return report.checkins_by_hour
    .filter((row) => row.event_id === eventId)
    .sort((a, b) => a.hour.localeCompare(b.hour));
}

/** "%87" style percentage, as Turkish writes it. */
export function formatPercent(ratio) {
  if (ratio === null || ratio === undefined) return "—";
  return new Intl.NumberFormat("tr-TR", { style: "percent", maximumFractionDigits: 0 }).format(
    ratio,
  );
}

export function formatCount(n) {
  return new Intl.NumberFormat("tr-TR").format(n);
}

/**
 * A price from the API, which counts money in minor units (kuruş), as major units
 * with two decimals: 14000 -> "140,00". Division by 100 is exact for display.
 */
export function formatPrice(minor) {
  return new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100);
}

export function formatHour(iso) {
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: TIME_ZONE,
  }).format(new Date(iso));
}

export function formatDate(iso) {
  return new Intl.DateTimeFormat("tr-TR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: TIME_ZONE,
  }).format(new Date(iso));
}

/** Round an axis maximum up to a clean step (1, 2, 5 x 10^n) with ~4 ticks. */
export function niceTicks(max, count = 4) {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  // Counts are whole numbers: a step under 1 would round to repeated labels (0, 1, 1).
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw));
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let t = 0; t <= top + step / 2; t += step) ticks.push(Math.round(t));
  return ticks;
}
