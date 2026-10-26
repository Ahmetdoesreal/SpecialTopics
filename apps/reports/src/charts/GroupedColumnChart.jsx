import { useState } from "react";
import { formatCount, niceTicks } from "../data/report.js";
import { columnPath, yScale } from "./geometry.js";
import { GRID_COLOR } from "./palette.js";
import { Legend } from "./Legend.jsx";
import { Tooltip } from "./Tooltip.jsx";

const WIDTH = 720;
const HEIGHT = 280;
const MARGIN = { top: 16, right: 8, bottom: 40, left: 44 };
const BAR_MAX = 24;
const GAP = 2;

/**
 * One group of columns per category, one column per series.
 * `groups`: [{ key, label, values: { [seriesKey]: number } }]
 * `series`: [{ key, label, color }] in fixed palette order.
 */
export function GroupedColumnChart({ title, groups, series }) {
  const [tip, setTip] = useState(null);
  const plotW = WIDTH - MARGIN.left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const max = Math.max(0, ...groups.flatMap((g) => series.map((s) => g.values[s.key])));
  const ticks = niceTicks(max);
  const y = yScale(ticks.at(-1), plotH);
  const band = plotW / Math.max(groups.length, 1);
  const bar = Math.min(BAR_MAX, (band * 0.7 - GAP * (series.length - 1)) / series.length);
  const groupW = bar * series.length + GAP * (series.length - 1);

  const show = (group, s, x, value) =>
    setTip({
      x: MARGIN.left + x + bar / 2,
      y: MARGIN.top + y(value),
      title: group.label,
      rows: series.map((other) => ({
        label: other.label,
        color: other.color,
        value: formatCount(group.values[other.key]),
        active: other.key === s.key,
      })),
    });

  return (
    <figure className="chart">
      <Legend items={series} />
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
            {groups.map((group, gi) => {
              const x0 = gi * band + (band - groupW) / 2;
              return (
                <g key={group.key} data-group={group.key}>
                  {series.map((s, si) => {
                    const x = x0 + si * (bar + GAP);
                    const value = group.values[s.key];
                    const label = `${group.label}, ${s.label}: ${formatCount(value)}`;
                    return (
                      <g key={s.key}>
                        <path
                          d={columnPath(x, y(value), bar, plotH - y(value))}
                          fill={s.color}
                          data-series={s.key}
                          data-value={value}
                        />
                        {/* Hit target: the whole slot height, wider than the mark. */}
                        <rect
                          className="chart__hit"
                          x={x - GAP / 2}
                          y={0}
                          width={bar + GAP}
                          height={plotH}
                          fill="transparent"
                          tabIndex={0}
                          aria-label={label}
                          onMouseEnter={() => show(group, s, x, value)}
                          onFocus={() => show(group, s, x, value)}
                          onBlur={() => setTip(null)}
                        />
                      </g>
                    );
                  })}
                  <text
                    className="chart__category"
                    x={gi * band + band / 2}
                    y={plotH + 22}
                    textAnchor="middle"
                  >
                    {group.label}
                  </text>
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
