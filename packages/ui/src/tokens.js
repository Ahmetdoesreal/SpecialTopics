// Dark theme design tokens. Single source of truth: theme.css mirrors these
// values as CSS custom properties (--ct-<kebab-name>), checked by tests.
// Tuned for dark venues: every text pairing meets WCAG AAA (7:1).
//
// MODEL-16 direction: graphite neutrals for every surface, an off-white primary
// action, and one accent, Bitcoin orange (`chain`), kept for things that live on
// the chain (blocks, transactions, confirmations, the node you are on).

export const colors = Object.freeze({
  bg: "#111112",
  surface: "#18181a",
  surfaceRaised: "#222225",
  border: "#2c2c30",
  borderStrong: "#76767d",
  text: "#ededed",
  textMuted: "#a8a8ae",
  primary: "#ededed",
  onPrimary: "#111112",
  secondary: "#222225",
  onSecondary: "#ededed",
  danger: "#ff7a70",
  onDanger: "#111112",
  success: "#4fd08f",
  onSuccess: "#111112",
  warning: "#ffc857",
  onWarning: "#111112",
  focus: "#f2f2f2",
  chain: "#f7931a",
  onChain: "#111112",
});

export const radii = Object.freeze({ sm: "6px", md: "10px", lg: "14px" });

export const space = Object.freeze({ xs: "4px", sm: "8px", md: "16px", lg: "24px", xl: "32px" });

export const font = Object.freeze({
  family: '"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  familyMono: '"IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace',
  sizeSmall: "13px",
  sizeBase: "16px",
  sizeLarge: "20px",
});

/** CSS custom property name for a token, e.g. ("colors", "onPrimary") -> "--ct-color-on-primary". */
export function cssVar(group, name) {
  const prefix = { colors: "color", radii: "radius", space: "space", font: "font" }[group];
  const kebab = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return `--ct-${prefix}-${kebab}`;
}
