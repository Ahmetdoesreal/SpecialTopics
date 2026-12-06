import { formatAge, formatNumber } from "./format.js";

/**
 * The last blocks of the chain, newest on the left, with the mempool waiting in
 * front of them (MODEL-16 moment). `marks` maps a block height to a short tag,
 * like "Mint" or "Atama", and gives that block the chain accent.
 *
 * MODEL-18: with `onSelect(block)` every block is a button (pressed when its
 * height is `selected`), so an app can open the block's transactions.
 */
export function BlockStrip({
  blocks = [],
  mempool,
  marks = {},
  nowMs,
  label = "Son bloklar",
  onSelect,
  selected = null,
  className,
  ...rest
}) {
  const classes = ["ct-blocks", className].filter(Boolean).join(" ");
  const now = nowMs ?? Date.now();
  return (
    // The strip scrolls sideways on a phone, so it takes focus for keyboard scrolling.
    <ol className={classes} aria-label={label} tabIndex={0} {...rest}>
      {mempool !== undefined && mempool !== null && (
        <li className="ct-blocks__item ct-blocks__item--pending">
          <span className="ct-blocks__height">Mempool</span>
          <span className="ct-blocks__meta">{formatNumber(mempool)} işlem bekliyor</span>
          <span className="ct-blocks__meta">sıradaki blok</span>
        </li>
      )}
      {blocks.map((block) => {
        const mark = marks[block.height];
        const body = (
          <>
            <span className="ct-blocks__height">
              <span className="ct-visually-hidden">Blok </span>
              {formatNumber(block.height)}
            </span>
            <span className="ct-blocks__meta">{formatNumber(block.tx_count)} işlem</span>
            <span className="ct-blocks__meta">{formatAge(block.time, now)} önce</span>
            {mark && <span className="ct-blocks__mark">{mark}</span>}
          </>
        );
        const classes = [
          "ct-blocks__item",
          mark && "ct-blocks__item--marked",
          onSelect && "ct-blocks__item--selectable",
          onSelect && selected === block.height && "ct-blocks__item--selected",
        ];
        return (
          <li key={block.hash} className={classes.filter(Boolean).join(" ")} title={block.hash}>
            {onSelect ? (
              <button
                type="button"
                className="ct-blocks__select"
                aria-pressed={selected === block.height}
                onClick={() => onSelect(block)}
              >
                {body}
              </button>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ol>
  );
}
