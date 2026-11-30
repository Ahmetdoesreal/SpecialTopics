export const BUTTON_VARIANTS = Object.freeze(["primary", "secondary", "danger", "link"]);
export const BUTTON_SIZES = Object.freeze(["md", "lg"]);

/**
 * Themed button. Defaults to type="button" so it never submits a form by accident.
 * Extra props (onClick, disabled, aria-*, ref, ...) go to the <button>.
 *
 * `variant="link"` looks like a link but is a button (it acts, it does not
 * navigate). `busy` marks a running action: aria-busy, and disabled so a second
 * click cannot start it again (MODEL-13).
 */
export function Button({
  variant = "primary",
  size = "md",
  fullWidth = false,
  type = "button",
  className,
  busy = false,
  disabled,
  ...rest
}) {
  if (!BUTTON_VARIANTS.includes(variant)) {
    throw new Error(`Button: unknown variant "${variant}"`);
  }
  if (!BUTTON_SIZES.includes(size)) {
    throw new Error(`Button: unknown size "${size}"`);
  }
  const classes = [
    "ct-button",
    `ct-button--${variant}`,
    `ct-button--${size}`,
    fullWidth && "ct-button--full",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type={type}
      className={classes}
      disabled={disabled || busy}
      aria-busy={busy ? "true" : undefined}
      {...rest}
    />
  );
}
