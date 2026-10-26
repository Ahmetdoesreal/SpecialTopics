import { formatCount, formatPercent } from "./data/report.js";

/** Headline figures: no plot, just the numbers. */
export function StatTiles({ totals }) {
  const tiles = [
    { key: "events", label: "Etkinlik", value: formatCount(totals.events) },
    { key: "minted", label: "Üretilen bilet", value: formatCount(totals.minted) },
    { key: "transferred", label: "Transfer edilen", value: formatCount(totals.transferred) },
    { key: "attendance", label: "Katılım oranı", value: formatPercent(totals.attendance) },
  ];
  return (
    <dl className="reports__tiles">
      {tiles.map((tile) => (
        <div key={tile.key} className="reports__tile" data-tile={tile.key}>
          <dt>{tile.label}</dt>
          <dd>{tile.value}</dd>
        </div>
      ))}
    </dl>
  );
}
