// Recent challenges of this gate screen (GATE-13).
//
// The gate refreshes its QR after every answer and when it expires, so a wallet
// answer for an older nonce never matches the current challenge. Remembering the
// last few challenges lets the gate say why, without asking the server:
//
//   nonce_reused       an answer for this nonce was already checked here
//                      (a screenshot of an answer that let someone in)
//   challenge_expired  the nonce was shown here but its time ran out
//   other_challenge    anything else: a QR replaced early, another gate's QR,
//                      or one from before the page was reloaded
//
// The server enforces the same rules (expiry, single-use nonce); this only saves
// a round trip and gives the operator the precise reason. Nonces only, in memory.

export const HISTORY_LIMIT = 16;

/** History with `challenge` added (latest last); the same nonce is kept once. */
export function rememberChallenge(history, challenge) {
  if (!challenge?.nonce) return history;
  if (history.some((entry) => entry.nonce === challenge.nonce)) return history;
  const entry = { nonce: challenge.nonce, expiresAt: challenge.expires_at, answered: false };
  return [...history, entry].slice(-HISTORY_LIMIT);
}

/** History with `nonce` marked as sent for checking (the server burns it). */
export function markAnswered(history, nonce) {
  return history.map((entry) => (entry.nonce === nonce ? { ...entry, answered: true } : entry));
}

/** Why an answer for `nonce` cannot be checked against the current challenge. */
export function staleReason(history, nonce, nowMs) {
  const entry = history.find((e) => e.nonce === nonce);
  if (!entry) return "other_challenge";
  if (entry.answered) return "nonce_reused";
  if (typeof entry.expiresAt === "number" && nowMs / 1000 > entry.expiresAt) return "challenge_expired";
  return "other_challenge";
}

/** True when `challenge` has run out at `nowMs` (the server would refuse it). */
export function challengeExpired(challenge, nowMs) {
  return typeof challenge?.expires_at === "number" && nowMs / 1000 > challenge.expires_at;
}
