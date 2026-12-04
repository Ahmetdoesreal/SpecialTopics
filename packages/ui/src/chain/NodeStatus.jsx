import { formatNumber, networkLabel } from "./format.js";

/**
 * Which node this app reads the chain from, and what it sees: network, tip height,
 * peers. A dot in the chain colour means the node answered; a red one that it did
 * not, and the text says so too.
 */
export function NodeStatus({ status, error, title = "Düğüm", className, ...rest }) {
  const live = Boolean(status) && !error;
  const classes = ["ct-node", live ? "ct-node--live" : "ct-node--down", className].filter(Boolean).join(" ");
  return (
    <div className={classes} {...rest}>
      <span className="ct-node__dot" aria-hidden="true" />
      <span className="ct-node__name">
        <span className="ct-visually-hidden">{title}: </span>
        {status?.node ?? "—"}
      </span>
      {live ? (
        <>
          <span className="ct-node__fact">{networkLabel(status.network)}</span>
          <span className="ct-node__fact">
            <span className="ct-node__key">Blok</span> <code>{formatNumber(status.height)}</code>
          </span>
          {status.peers !== undefined && (
            <span className="ct-node__fact">
              <code>{formatNumber(status.peers)}</code> <span className="ct-node__key">eş</span>
            </span>
          )}
        </>
      ) : (
        <span className="ct-node__fact">{error ?? "Bağlanıyor"}</span>
      )}
    </div>
  );
}
