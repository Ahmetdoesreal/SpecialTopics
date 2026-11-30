import { useId } from "react";

function useFieldIds(id, hint, error) {
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return { inputId, hintId, errorId, describedBy };
}

function FieldFrame({ inputId, label, required, hint, hintId, error, errorId, className, children }) {
  if (!label) {
    throw new Error("Field: label is required");
  }
  const classes = ["ct-field", error && "ct-field--invalid", className].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <label className="ct-field__label" htmlFor={inputId}>
        {label}
        {required && (
          <span className="ct-field__required" aria-hidden="true">
            {" *"}
          </span>
        )}
      </label>
      {children}
      {hint && (
        <p id={hintId} className="ct-field__hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="ct-field__error">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Labelled <input> with hint and error text wired through aria-describedby and
 * aria-invalid. Other props (type, value, onChange, min, ref, ...) go to the input.
 */
export function TextField({ id, label, hint, error, required, className, ...inputProps }) {
  const ids = useFieldIds(id, hint, error);
  return (
    <FieldFrame {...ids} label={label} required={required} hint={hint} error={error} className={className}>
      <input
        id={ids.inputId}
        className="ct-field__control"
        required={required}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={ids.describedBy}
        {...inputProps}
      />
    </FieldFrame>
  );
}

/** Labelled <select>; ``options`` is a list of {value, label}. */
export function SelectField({
  id,
  label,
  hint,
  error,
  required,
  options,
  placeholder,
  className,
  ...selectProps
}) {
  const ids = useFieldIds(id, hint, error);
  return (
    <FieldFrame {...ids} label={label} required={required} hint={hint} error={error} className={className}>
      <select
        id={ids.inputId}
        className="ct-field__control"
        required={required}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={ids.describedBy}
        {...selectProps}
      >
        {placeholder && <option value="">{placeholder}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </FieldFrame>
  );
}

/** Labelled <textarea> (CSV, recovery words) with the same hint and error wiring. */
export function TextAreaField({ id, label, hint, error, required, className, rows = 4, ...textareaProps }) {
  const ids = useFieldIds(id, hint, error);
  return (
    <FieldFrame {...ids} label={label} required={required} hint={hint} error={error} className={className}>
      <textarea
        id={ids.inputId}
        className="ct-field__control ct-field__control--multiline"
        rows={rows}
        required={required}
        aria-invalid={error ? "true" : undefined}
        aria-describedby={ids.describedBy}
        {...textareaProps}
      />
    </FieldFrame>
  );
}

/**
 * A checkbox whose whole label is the touch target (44px), for "I checked the
 * payment" or "I wrote the words down" (MODEL-13). Hint and error sit under it,
 * indented to the label text, and are tied to the box by aria-describedby.
 */
export function CheckboxField({ id, label, hint, error, required, className, ...inputProps }) {
  const ids = useFieldIds(id, hint, error);
  if (!label) {
    throw new Error("Field: label is required");
  }
  const classes = ["ct-check", error && "ct-check--invalid", className].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <label className="ct-check__label" htmlFor={ids.inputId}>
        <input
          id={ids.inputId}
          type="checkbox"
          className="ct-check__box"
          required={required}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={ids.describedBy}
          {...inputProps}
        />
        <span>
          {label}
          {required && (
            <span className="ct-field__required" aria-hidden="true">
              {" *"}
            </span>
          )}
        </span>
      </label>
      {hint && (
        <p id={ids.hintId} className="ct-field__hint ct-check__note">
          {hint}
        </p>
      )}
      {error && (
        <p id={ids.errorId} className="ct-field__error ct-check__note">
          {error}
        </p>
      )}
    </div>
  );
}
