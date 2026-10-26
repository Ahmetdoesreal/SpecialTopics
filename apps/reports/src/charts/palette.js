/**
 * Series colours for the dark surface (`--ct-color-surface`, #151922).
 * Checked with the dataviz palette validator in dark mode: adjacent-pair CVD
 * ΔE >= 12.8, normal-vision ΔE >= 27.4, contrast >= 3:1 against the surface.
 * Fixed order: a metric keeps its colour whatever is filtered out.
 */
export const SERIES_COLORS = Object.freeze({
  minted: "#338ced",
  transferred: "#e76624",
  used: "#00a888",
});

/** The single-series (hourly) chart uses the first slot. */
export const SINGLE_SERIES_COLOR = SERIES_COLORS.minted;

/** Hairline grid and axis: one step off the surface. */
export const GRID_COLOR = "var(--ct-color-border)";
