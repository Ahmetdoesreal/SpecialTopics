// Dark theme design tokens. Single source of truth: theme.css mirrors these
// values as CSS custom properties (--ct-<kebab-name>), checked by tests.
// Tuned for dark venues: every text pairing meets WCAG AAA (7:1).

export const colors = Object.freeze({
  bg: "#0b0d12",
  surface: "#151922",
  surfaceRaised: "#1d2230",
  border: "#2a3142",
  borderStrong: "#6b7590",
  text: "#f2f4f8",
  textMuted: "#a7b0c0",
  primary: "#7aa2ff",
  onPrimary: "#0b0d12",
  secondary: "#2a3142",
  onSecondary: "#f2f4f8",
  danger: "#ff6b6b",
  onDanger: "#0b0d12",
  success: "#3ddc84",
  onSuccess: "#0b0d12",
  warning: "#ffc857",
  onWarning: "#0b0d12",
  focus: "#ffd166",
});

export const radii = Object.freeze({ sm: "6px", md: "10px", lg: "16px" });

export const space = Object.freeze({ xs: "4px", sm: "8px", md: "16px", lg: "24px", xl: "32px" });

export const font = Object.freeze({
  family: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  sizeBase: "16px",
  sizeLarge: "20px",
});

/** CSS custom property name for a token, e.g. ("colors", "onPrimary") -> "--ct-color-on-primary". */
export function cssVar(group, name) {
  const prefix = { colors: "color", radii: "radius", space: "space", font: "font" }[group];
  const kebab = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return `--ct-${prefix}-${kebab}`;
}
