import { statusLabel } from "./eventStatus.js";

/** Coloured pill for an event status; the text carries the meaning, colour only helps. */
export function StatusBadge({ status }) {
  return (
    <span className={`panel__badge panel__badge--${status}`} data-status={status}>
      {status === "minting" && <span className="panel__badge-dot" aria-hidden="true" />}
      {statusLabel(status)}
    </span>
  );
}
