// Timing of each check-in at the gate (GATE-06).
//
// The target: a guest's answer is on the gate screen within TARGET_MS of the
// camera frame that showed it. A check-in is timed in phases, each between two
// marks taken where the gate does the work:
//
//   frame    the camera frame that held the answer QR was captured
//   decoded  jsQR (and the low-light retry) found the text in it
//   sent     the answer was parsed, checked against the challenge and sent
//            to /gate/verify (or to the offline check)
//   answered the verdict came back
//   shown    the result screen was painted (the next animation frame)
//
// so  read = decoded - frame,  check = sent - decoded,  verify = answered - sent,
// render = shown - answered,  total = shown - frame.
//
// Local refusals (a stale QR, a copy) have no verify phase. The last `limit`
// check-ins are kept in memory only: times and outcome, no ticket or key.

export const TARGET_MS = 2000;
export const PHASES = Object.freeze(["read", "check", "verify", "render"]);
export const PHASE_LABELS = Object.freeze({
  read: "QR çözme",
  check: "Yanıt denetimi",
  verify: "Doğrulama (API)",
  render: "Ekrana yansıma",
  total: "Toplam",
});
const MARKS = ["frame", "decoded", "sent", "answered", "shown"];
const SPANS = { read: ["frame", "decoded"], check: ["decoded", "sent"], verify: ["sent", "answered"] };

/** The `p`th percentile (0..1) of `values`, nearest rank; null for none. */
export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[rank];
}

/** Phase durations (ms) of one finished check-in's marks. */
export function phasesOf(marks) {
  const span = (from, to) =>
    Number.isFinite(marks[from]) && Number.isFinite(marks[to]) ? Math.max(0, marks[to] - marks[from]) : null;
  const durations = {};
  for (const [phase, [from, to]] of Object.entries(SPANS)) durations[phase] = span(from, to);
  // Without a verify phase the result follows the local check directly.
  durations.render = Number.isFinite(marks.answered) ? span("answered", "shown") : span("sent", "shown");
  if (durations.check === null && Number.isFinite(marks.shown)) durations.check = span("decoded", "shown");
  durations.total = span("frame", "shown") ?? span("decoded", "shown");
  return durations;
}

/** count, under-target share, p50/p95/max per phase and the slowest phase by p95. */
export function summarize(records, target = TARGET_MS) {
  const done = records.filter((r) => Number.isFinite(r.phases.total));
  const stats = {};
  for (const phase of [...PHASES, "total"]) {
    const values = done.map((r) => r.phases[phase]).filter(Number.isFinite);
    stats[phase] = {
      count: values.length,
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
      max: values.length ? Math.max(...values) : null,
    };
  }
  const slowest = PHASES.filter((p) => stats[p].p95 !== null).sort((a, b) => stats[b].p95 - stats[a].p95)[0] ?? null;
  return {
    count: done.length,
    underTarget: done.filter((r) => r.phases.total <= target).length,
    target,
    stats,
    bottleneck: slowest,
  };
}

/**
 * `now()`: milliseconds on a monotonic clock (performance.now()).
 * `begin(frameAt)` starts a check-in and returns its handle; `mark(handle, name)`
 * stamps a phase; `finish(handle, outcome)` closes it.
 */
export function createCheckinTiming({ now = () => globalThis.performance.now(), limit = 50, onChange } = {}) {
  let records = [];
  let seq = 0;

  function begin(frameAt = null, decodedAt = now()) {
    seq += 1;
    return { id: seq, marks: { frame: Number.isFinite(frameAt) ? frameAt : null, decoded: decodedAt } };
  }

  function mark(handle, name, at = now()) {
    if (!handle || !MARKS.includes(name)) return;
    handle.marks[name] = at;
  }

  function finish(handle, outcome, at = now()) {
    if (!handle || handle.done) return null;
    handle.done = true;
    handle.marks.shown = at;
    const record = { id: handle.id, outcome, marks: { ...handle.marks }, phases: phasesOf(handle.marks) };
    records = [...records, record].slice(-limit);
    onChange?.(records);
    return record;
  }

  return {
    begin,
    mark,
    finish,
    records: () => records,
    summary: (target) => summarize(records, target),
    clear() {
      records = [];
      onChange?.(records);
    },
    /** Records as JSON for a report: phases rounded to 0.1 ms. */
    export() {
      const round = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
      return {
        target_ms: TARGET_MS,
        checkins: records.map((r) => ({
          outcome: r.outcome,
          ...Object.fromEntries(Object.entries(r.phases).map(([k, v]) => [`${k}_ms`, round(v)])),
        })),
        summary: summarize(records),
      };
    },
  };
}
