export const NOTICE_TONES = Object.freeze(["info", "success", "warning", "danger"]);

/**
 * Inline notification. Warnings and errors use role="alert" (announced at once);
 * info and success use role="status" (announced politely).
 */
export function Notice({
  tone = "info",
  title,
  children,
  onDismiss,
  dismissLabel = "Dismiss",
  className,
  ...rest
}) {
  if (!NOTICE_TONES.includes(tone)) {
    throw new Error(`Notice: unknown tone "${tone}"`);
  }
  const role = tone === "warning" || tone === "danger" ? "alert" : "status";
  const classes = ["ct-notice", `ct-notice--${tone}`, className].filter(Boolean).join(" ");
  return (
    <div role={role} className={classes} {...rest}>
      <div className="ct-notice__content">
        {title && <p className="ct-notice__title">{title}</p>}
        {children && <div className="ct-notice__body">{children}</div>}
      </div>
      {onDismiss && (
        <button type="button" className="ct-notice__dismiss" onClick={onDismiss} aria-label={dismissLabel}>
          ×
        </button>
      )}
    </div>
  );
}
