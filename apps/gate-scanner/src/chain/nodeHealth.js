/**
 * GATE-16: can the gate trust its own node's answer? A node still fetching
 * blocks it already has headers for, or whose newest block is old, answers from
 * a past state of the chain: a ticket spent since then still looks unspent.
 */
export const STALE_TIP_MS = 60 * 60 * 1000;

export function nodeHealth(info, nowMs, staleMs = STALE_TIP_MS) {
  if (!info) return null;
  if (Number.isFinite(info.headers) && info.headers > info.height) {
    return {
      state: "syncing",
      title: "Kapı düğümü eşitleniyor",
      text: `Blok ${info.height} / ${info.headers}. Zincir kontrolü eksik bilgiye dayanabilir`,
    };
  }
  if (Number.isFinite(info.tipTime)) {
    const ageMs = nowMs - info.tipTime * 1000;
    if (ageMs > staleMs) {
      return {
        state: "stale",
        title: "Kapı düğümü geride olabilir",
        text: `Son blok ${Math.round(ageMs / 60_000)} dk önce. Düğüm ağdan kopmuş olabilir; zincir kontrolü eski bilgiye dayanır`,
      };
    }
  }
  return { state: "ok" };
}
