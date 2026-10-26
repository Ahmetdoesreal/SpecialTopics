/**
 * Hover/focus tooltip placed over the chart. `x`/`y` are in viewBox units;
 * `width`/`height` are the viewBox size so the tip tracks the scaled SVG.
 */
export function Tooltip({ tip, width, height }) {
  if (!tip) return null;
  const left = (tip.x / width) * 100;
  const top = (tip.y / height) * 100;
  const flip = left > 70;
  return (
    <div
      className="chart__tooltip"
      role="status"
      style={{
        left: `${left}%`,
        top: `${top}%`,
        transform: `translate(${flip ? "calc(-100% - 8px)" : "8px"}, -100%)`,
      }}
    >
      <div className="chart__tooltip-title">{tip.title}</div>
      {tip.rows.map((row) => (
        <div
          key={row.label}
          className={row.active ? "chart__tooltip-row is-active" : "chart__tooltip-row"}
        >
          {row.color && (
            <span className="chart__swatch" style={{ background: row.color }} aria-hidden="true" />
          )}
          <span>{row.label}</span>
          <span className="chart__tooltip-value">{row.value}</span>
        </div>
      ))}
    </div>
  );
}
