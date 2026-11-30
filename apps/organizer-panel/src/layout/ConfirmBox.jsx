import { useId } from "react";

/**
 * A checkbox the organizer must tick before acting ("I received the payment"),
 * with its error under it, tied to the box by aria-describedby (PANEL-12).
 */
export function ConfirmBox({ checked, onChange, error, disabled, children, name }) {
  const errorId = useId();
  return (
    <div className="panel__confirm-field">
      <label className="panel__confirm">
        <input
          type="checkbox"
          name={name}
          checked={checked}
          disabled={disabled}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        {children}
      </label>
      {error && (
        <p id={errorId} className="ct-field__error">
          {error}
        </p>
      )}
    </div>
  );
}
