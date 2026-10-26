import { useState } from "react";
import { formatCount, niceTicks } from "../data/report.js";
import { columnPath, yScale } from "./geometry.js";
import { GRID_COLOR, SINGLE_SERIES_COLOR } from "./palette.js";
import { Tooltip } from "./Tooltip.jsx";

const WIDTH = 720;
const HEIGHT = 240;
const MARGIN = { top: 24, right: 8, bottom: 32, left: 44 };
const BAR_MAX = 24;

/**
 * Single-series columns: no legend (the title names the series); only the
 * peak carries a direct label, the axis and tooltip carry the rest.
 * `points`: [{ key, label, value }]
 */
export function ColumnChart({ title, points, valueLabel, color = SINGLE_SERIES_COLOR }) {
  const [tip, setTip] = useState(null);
  const plotW = WIDTH - MARGIN.left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const max = Math.max(0, ...points.map((p) => p.value));
  const ticks = niceTicks(max);
  const y = yScale(ticks.at(-1), plotH);
  const band = plotW / Math.max(points.length, 1);
  const bar = Math.min(BAR_MAX, band - 2);
  const peak = points.findIndex((p) => p.value === max && max > 0);

  const show = (point, x) =>
    setTip({
      x: MARGIN.left + x + bar / 2,
      y: MARGIN.top + y(point.value),
      title: point.label,
      rows: [{ label: valueLabel, value: formatCount(point.value) }],
    });

  return (
    <figure className="chart">
      <div className="chart__plot">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role="img"
          aria-label={title}
          onMouseLeave={() => setTip(null)}
        >
          <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
            {ticks.map((t) => (
              <g key={t} className="chart__tick">
                <line x1={0} x2={plotW} y1={y(t)} y2={y(t)} stroke={GRID_COLOR} strokeWidth={1} />
                <text x={-8} y={y(t)} dy="0.32em" textAnchor="end">
                  {formatCount(t)}
                </text>
              </g>
            ))}
            {points.map((point, i) => {
              const x = i * band + (band - bar) / 2;
              return (
                <g key={point.key}>
                  <path
                    d={columnPath(x, y(point.value), bar, plotH - y(point.value))}
                    fill={color}
                    data-value={point.value}
                  />
                  {i === peak && (
                    <text
                      className="chart__value"
                      x={x + bar / 2}
                      y={y(point.value) - 6}
                      textAnchor="middle"
                    >
                      {formatCount(point.value)}
                    </text>
                  )}
                  <text
                    className="chart__category"
                    x={x + bar / 2}
                    y={plotH + 20}
                    textAnchor="middle"
                  >
                    {point.label}
                  </text>
                  <rect
                    className="chart__hit"
                    x={i * band}
                    y={0}
                    width={band}
                    height={plotH}
                    fill="transparent"
                    tabIndex={0}
                    aria-label={`${point.label}: ${formatCount(point.value)} ${valueLabel}`}
                    onMouseEnter={() => show(point, x)}
                    onFocus={() => show(point, x)}
                    onBlur={() => setTip(null)}
                  />
                </g>
              );
            })}
          </g>
        </svg>
        <Tooltip tip={tip} width={WIDTH} height={HEIGHT} />
      </div>
    </figure>
  );
}
