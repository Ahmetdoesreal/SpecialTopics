import { Button, ConfirmationMeter, formatNumber } from "@campus-tickets/ui";
import { Check, KeyRound, Link2, LoaderCircle, ScanLine, TriangleAlert, Unlink, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { CHAIN_TEXT, peerText, workText } from "../chain/chainCheck.js";
import { REASON_TEXT, formatTime } from "./parseResponse.js";

/** How long each verdict stays up; rejections longer, the operator may need to talk. */
export const HOLD_MS = Object.freeze({ accepted: 2500, rejected: 5000, local: 3000, error: 4000, auth: 6000 });

/**
 * GATE-17: the chain line arrives after the verdict (two nodes are asked). The
 * screen stays up until it has been readable for CHAIN_HOLD_MS, but never more
 * than CHAIN_WAIT_MAX_MS past its own hold while the nodes are still answering.
 */
export const CHAIN_HOLD_MS = 2000;
export const CHAIN_WAIT_MAX_MS = 4000;

// GATE-15: sentence case, no trailing periods, lucide marks instead of glyphs.
const VIEW = {
  accepted: { tone: "accepted", Icon: Check, title: "Giriş onaylandı" },
  rejected: { tone: "rejected", Icon: X, title: "Giriş reddedildi" },
  local: { tone: "warning", Icon: ScanLine, title: "Okunamadı" },
  error: { tone: "warning", Icon: TriangleAlert, title: "Doğrulanamadı" },
  auth: { tone: "warning", Icon: KeyRound, title: "Kapı anahtarı reddedildi" },
};

const CHAIN_ICON = { verified: Link2, unspent: Link2, checking: LoaderCircle };

/**
 * GATE-15: what the gate's own node says about the ticket's output, under the
 * verdict: checking, verified (block, confirmations) or a warning.
 */
export function ChainLine({ chain }) {
  const state = chain === "checking" ? "checking" : chain.state;
  const Icon = CHAIN_ICON[state] ?? Unlink;
  const text = state === "checking" ? "Zincir okunuyor…" : CHAIN_TEXT[state];
  const where = [chain.node, chain.height ? `blok ${formatNumber(chain.height)}` : null].filter(Boolean);
  return (
    <div className="gate-result__chain" data-state={state}>
      <Icon className="gate-result__chain-icon" size={20} strokeWidth={1.75} aria-hidden="true" />
      <span>{[text, ...where].join(" · ")}</span>
      {chain.confirmations !== null && chain.confirmations !== undefined && (
        <ConfirmationMeter confirmations={chain.confirmations} />
      )}
      {chain.work && (
        <span className="gate-result__work" data-state={chain.work.state}>
          {workText(chain.work)}
        </span>
      )}
      {chain.peer && (
        <span className="gate-result__peer" data-agrees={chain.peer.agrees}>
          {peerText(chain.peer)}
        </span>
      )}
    </div>
  );
}

const AUTH_DETAIL = {
  401: "Kapı anahtarı eksik ya da geçersiz. Ayarlardan anahtarı girin.",
  403: "Anahtar bu kapıya ait değil. Kapı adını kontrol edin.",
};

export function resultDetail(result) {
  if (result.kind === "accepted") {
    const ticket = `Bilet ${result.ticketId.slice(0, 12)}…`;
    return result.firstCheckinAt ? `${ticket} Giriş saati: ${formatTime(result.firstCheckinAt)}.` : ticket;
  }
  if (result.kind === "error") return "Sunucuya ulaşılamadı. Tekrar okutun.";
  if (result.kind === "auth") return AUTH_DETAIL[result.status] ?? AUTH_DETAIL[401];
  const text = REASON_TEXT[result.reason] ?? result.reason;
  return result.reason === "already_used" && result.firstCheckinAt
    ? `${text} İlk giriş: ${formatTime(result.firstCheckinAt)}.`
    : text;
}

/**
 * Full-screen verdict, readable from a distance: colour, a large symbol and the
 * words all say the same thing. Closes itself after HOLD_MS or on "Devam".
 */
export function ResultScreen({ result, chain = null, onDismiss, holdMs = HOLD_MS }) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const button = useRef(null);
  // Both must be done before the screen closes by itself: its own hold, and the
  // chain line's reading time (done at once when there is no chain line).
  const done = useRef({ hold: false, chain: true });

  useEffect(() => {
    if (!result) return undefined;
    button.current?.focus();
    const hold = holdMs[result.kind] ?? 3000;
    done.current = { hold: false, chain: true };
    const timer = setTimeout(() => {
      done.current.hold = true;
      if (done.current.chain) dismiss.current();
    }, hold);
    const cap = setTimeout(() => dismiss.current(), hold + CHAIN_WAIT_MAX_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(cap);
    };
  }, [result, holdMs]);

  useEffect(() => {
    if (!result || !chain) return undefined;
    done.current.chain = false;
    if (chain === "checking") return undefined;
    const timer = setTimeout(() => {
      done.current.chain = true;
      if (done.current.hold) dismiss.current();
    }, CHAIN_HOLD_MS);
    return () => clearTimeout(timer);
  }, [result, chain]);

  if (!result) return null;
  const view = VIEW[result.kind];
  return (
    <div className={`gate-result gate-result--${view.tone}`} role="alert" data-kind={result.kind}>
      <view.Icon className="gate-result__icon" strokeWidth={1.5} aria-hidden="true" data-icon={result.kind} />
      <p className="gate-result__title">{view.title}</p>
      <p className="gate-result__detail">{resultDetail(result)}</p>
      {result.offline && <p className="gate-result__mode">Çevrimdışı doğrulandı (cihazdaki liste)</p>}
      {chain && <ChainLine chain={chain} />}
      <Button ref={button} variant="secondary" size="lg" onClick={() => dismiss.current()}>
        Devam
      </Button>
    </div>
  );
}
