import { useLayoutEffect, useRef } from "react";

/**
 * Column header text for every data cell, as `data-label` (PANEL-03).
 *
 * On narrow screens the panel's tables turn each row into a card and hide the
 * header row; the CSS shows `data-label` before each cell, so a value is never
 * shown without its column name. Explicit ARIA table roles are set as well:
 * some browsers drop table semantics once rows are no longer `display:
 * table-row`, and screen reader users would lose the headers.
 */
export function labelCells(table) {
  const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent.trim());
  table.setAttribute("role", "table");
  for (const group of table.querySelectorAll("thead, tbody")) group.setAttribute("role", "rowgroup");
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

/** A `panel__table` whose cells carry their column names (see labelCells). */
export function LabelledTable({ className, children, ...rest }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (ref.current) labelCells(ref.current);
  });
  return (
    <table ref={ref} className={["panel__table", className].filter(Boolean).join(" ")} {...rest}>
      {children}
    </table>
  );
}
