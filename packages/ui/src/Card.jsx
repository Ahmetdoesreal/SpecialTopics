import { useId } from "react";

/**
 * Surface container. With a title, the card is labelled by its heading so
 * screen readers announce it as a named region.
 */
export function Card({
  title,
  headingLevel = 2,
  footer,
  as: Element = "section",
  className,
  children,
  ...rest
}) {
  const titleId = useId();
  if (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6) {
    throw new Error(`Card: headingLevel must be 1-6, got ${headingLevel}`);
  }
  const Heading = `h${headingLevel}`;
  const classes = ["ct-card", className].filter(Boolean).join(" ");
  return (
    <Element className={classes} aria-labelledby={title ? titleId : undefined} {...rest}>
      {title && (
        <Heading id={titleId} className="ct-card__title">
          {title}
        </Heading>
      )}
      <div className="ct-card__body">{children}</div>
      {footer && <div className="ct-card__footer">{footer}</div>}
    </Element>
  );
}
