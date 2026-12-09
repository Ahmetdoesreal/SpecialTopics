// GATE-19: are the gate's two nodes on the same chain?
//
// Two nodes at different heights may simply be a block apart. Two nodes on
// different branches give different answers about the same ticket, and comparing
// heights alone cannot tell the two cases apart. The gate compares block hashes:
// at the lower of the two tips, and when they differ, it searches down for the
// last block both have, where the chains split.

/** How far below the lower tip the split point is searched for. */
export const SPLIT_SEARCH_DEPTH = 64;

async function hashAt(rest, height, info) {
  if (height === info.height) return info.tip;
  const [header] = await rest.headers(height, 1);
  return header?.hash ?? null;
}

/**
 * `{state, height, lag, behind, forkAt}` where state is
 * - `same`: both at the same tip;
 * - `behind`: one chain, one node `lag` blocks behind (`behind` names it);
 * - `split`: different blocks at the same height; `forkAt` is the last block
 *   both have (null when it is deeper than SPLIT_SEARCH_DEPTH);
 * - `unknown`: either node did not answer.
 */
export async function compareChains(own, peer) {
  let a;
  let b;
  try {
    [a, b] = await Promise.all([own.rest.chainInfo(), peer.rest.chainInfo()]);
  } catch {
    return { state: "unknown" };
  }
  const low = Math.min(a.height, b.height);
  const lag = Math.abs(a.height - b.height);
  const behind = a.height < b.height ? own.name : b.height < a.height ? peer.name : null;
  try {
    const same = async (h) => (await hashAt(own.rest, h, a)) === (await hashAt(peer.rest, h, b));
    if (await same(low)) {
      return lag === 0 ? { state: "same", height: low, lag: 0 } : { state: "behind", height: low, lag, behind };
    }
    // Binary search for the highest block both share, within the search depth.
    let lo = Math.max(0, low - SPLIT_SEARCH_DEPTH);
    if (!(await same(lo))) return { state: "split", height: low, lag, forkAt: null };
    let hi = low;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await same(mid)) lo = mid;
      else hi = mid;
    }
    return { state: "split", height: low, lag, forkAt: lo };
  } catch {
    return { state: "unknown" };
  }
}

/** The line (or warning) the gate shows under its two nodes. */
export function splitText(result, own, peer) {
  if (result.state === "same") return `${own} ve ${peer} aynı zincirde · blok ${result.height}`;
  if (result.state === "behind") return `Aynı zincir; ${result.behind} ${result.lag} blok geride`;
  if (result.state === "split") {
    return result.forkAt === null
      ? `${own} ve ${peer} farklı zincirlerde; ayrılık ${SPLIT_SEARCH_DEPTH} bloktan derin`
      : `${own} ve ${peer} blok ${result.forkAt} sonrasında ayrıldı; biri terk edilecek bir dalda`;
  }
  return null;
}
