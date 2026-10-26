/**
 * Column with a 4 px rounded data end, square at the baseline.
 * (x, y) is the top-left corner; short columns get a smaller radius.
 */
export function columnPath(x, y, width, height, radius = 4) {
  if (height <= 0) return "";
  const r = Math.min(radius, width / 2, height);
  const bottom = y + height;
  return [
    `M${x},${bottom}`,
    `V${y + r}`,
    `A${r},${r} 0 0 1 ${x + r},${y}`,
    `H${x + width - r}`,
    `A${r},${r} 0 0 1 ${x + width},${y + r}`,
    `V${bottom}`,
    "Z",
  ].join(" ");
}

/** Linear scale from [0, max] to [height, 0] (SVG y grows downward). */
export function yScale(max, height) {
  return (value) => (max === 0 ? height : height - (value / max) * height);
}
