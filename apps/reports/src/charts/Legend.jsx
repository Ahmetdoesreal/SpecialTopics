/** Swatch + label pairs; text stays in the text colour, the swatch carries identity. */
export function Legend({ items }) {
  return (
    <ul className="chart__legend" aria-label="Gösterge">
      {items.map((item) => (
        <li key={item.key} className="chart__legend-item">
          <span className="chart__swatch" style={{ background: item.color }} aria-hidden="true" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}
