import { useLayoutEffect, useRef } from "react";

/**
 * Column header text for every data cell, as `data-label`, and explicit ARIA
 * table roles (MODEL-13, from the panel's PANEL-03 tables).
 *
 * A `stack` table turns each row into a card on narrow screens and hides the
 * header row; the CSS shows `data-label` before each cell, so a value is never
 * shown without its column name. Some browsers drop table semantics once rows
 * are no longer `display: table-row`, so the roles are set explicitly.
 */
export function labelCells(table) {
  const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent.trim());
  table.setAttribute("role", "table");
  for (const group of table.querySelectorAll("thead, tbody, tfoot")) group.setAttribute("role", "rowgroup");
  for (const row of table.querySelectorAll("tr")) {
    row.setAttribute("role", "row");
    [...row.children].forEach((cell, index) => {
      const inHead = cell.parentElement.parentElement.tagName === "THEAD";
      if (inHead) cell.setAttribute("role", "columnheader");
      else if (cell.tagName === "TH") cell.setAttribute("role", "rowheader");
      else cell.setAttribute("role", "cell");
      if (!inHead && cell.tagName === "TD" && headers[index]) cell.dataset.label = headers[index];
    });
  }
}

/**
 * A themed data table. `stack` (default) lays rows out as labelled cards on
 * phones; `numeric` right-aligns every column but the first (timings, counts).
 * Pass a `caption` (shown, or `captionHidden` for screen readers only) or an
 * aria-label.
 */
export function Table({ caption, captionHidden = false, stack = true, numeric = false, className, children, ...rest }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (ref.current && stack) labelCells(ref.current);
  });
  const classes = ["ct-table", stack && "ct-table--stack", numeric && "ct-table--numeric", className]
    .filter(Boolean)
    .join(" ");
  return (
    <table ref={ref} className={classes} {...rest}>
      {caption && <caption className={captionHidden ? "ct-visually-hidden" : "ct-table__caption"}>{caption}</caption>}
      {children}
    </table>
  );
}

/** Text for screen readers only (a table caption, "opens in a new tab", units). */
export function VisuallyHidden({ as: Element = "span", ...rest }) {
  return <Element className="ct-visually-hidden" {...rest} />;
}
