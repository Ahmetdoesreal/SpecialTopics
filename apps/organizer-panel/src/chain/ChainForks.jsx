import { formatNumber, shortHash } from "@campus-tickets/ui";

/** PANEL-20: what each branch status from getchaintips means to an organizer. */
export const BRANCH_TEXT = {
  "valid-fork": "doğrulandı, düğüm bu daldan ayrıldı",
  "valid-headers": "başlıkları geçerli, blokları eksik",
  "headers-only": "yalnızca başlıklar",
  invalid: "geçersiz, düğüm reddetti",
};

/**
 * The side branches the API's node knows besides its active chain (GET
 * /chain/status `chain_tips`), highest first, each with the block it split off at.
 */
export function sideBranches(status) {
  return (status?.chain_tips ?? [])
    .filter((tip) => tip.status !== "active")
    .map((tip) => ({ ...tip, splitAt: tip.height - tip.branch_length }));
}

/**
 * PANEL-20: did the network fork? One active tip means the node has only ever
 * seen one chain. More means two blocks were found for the same height (or a
 * branch was rejected); the panel lists each side branch, where it split off and
 * how long it is, so a reorganisation is visible rather than silent.
 */
export function ChainForks({ status }) {
  if (!status?.chain_tips) return null;
  const branches = sideBranches(status);
  if (branches.length === 0) {
    return (
      <p className="panel__forks-none" data-state="single">
        Tek zincir: {status.node} düğümü başka bir dal görmedi
      </p>
    );
  }
  return (
    <section className="panel__forks" aria-label="Zincir dalları">
      <p className="panel__forks-summary" role="status">
        {status.node} düğümü {formatNumber(branches.length)} yan dal gördü · aktif zincirin ucu blok{" "}
        {formatNumber(status.height)}
      </p>
      <ul className="panel__forks-list">
        {branches.map((tip) => (
          <li key={tip.hash} className="panel__fork" data-status={tip.status}>
            <span className="panel__fork-where">
              {formatNumber(tip.branch_length)} bloklu dal · ayrıldığı blok {formatNumber(tip.splitAt)}
            </span>
            <code className="panel__fork-hash" title={tip.hash}>
              {shortHash(tip.hash)}
            </code>
            <span className="panel__fork-status">{BRANCH_TEXT[tip.status] ?? tip.status}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
