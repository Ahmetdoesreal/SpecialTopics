import { confirmationState, FINAL_CONFIRMATIONS } from "./format.js";

/**
 * Six cells, one per block on top of the transaction (MODEL-16 signature detail).
 * The label says the same in words, so the meter never carries meaning by colour alone.
 */
export function ConfirmationMeter({ confirmations, label, className, ...rest }) {
  const { state, label: stateLabel } = confirmationState(confirmations);
  const filled = state === "unknown" ? 0 : Math.min(Math.max(confirmations, 0), FINAL_CONFIRMATIONS);
  const text = label ?? stateLabel;
  const classes = ["ct-confirm", `ct-confirm--${state}`, className].filter(Boolean).join(" ");
  return (
    <span className={classes} data-state={state} {...rest}>
      <span className="ct-confirm__cells" aria-hidden="true">
        {Array.from({ length: FINAL_CONFIRMATIONS }, (_, i) => (
          <span key={i} className="ct-confirm__cell" data-filled={i < filled || undefined} />
        ))}
      </span>
      <span className="ct-confirm__label">{text}</span>
    </span>
  );
}
