export const BUTTON_VARIANTS = Object.freeze(["primary", "secondary", "danger"]);
export const BUTTON_SIZES = Object.freeze(["md", "lg"]);

/**
 * Themed button. Defaults to type="button" so it never submits a form by accident.
 * Extra props (onClick, disabled, aria-*, ref, ...) go to the <button>.
 */
export function Button({
  variant = "primary",
  size = "md",
  fullWidth = false,
  type = "button",
  className,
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
  return <button type={type} className={classes} {...rest} />;
}
