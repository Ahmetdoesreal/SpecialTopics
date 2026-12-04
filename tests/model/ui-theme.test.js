// MODEL-11: dark theme tokens are readable in dark venues and theme.css mirrors them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { colors, cssVar, font, radii, space } from "../../packages/ui/src/tokens.js";

const css = readFileSync(new URL("../../packages/ui/src/theme.css", import.meta.url), "utf8");

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("color tokens", () => {
  it("are 6-digit hex colors", () => {
    for (const value of Object.values(colors)) expect(value).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each([
    ["text", "bg"],
    ["text", "surface"],
    ["text", "surfaceRaised"],
    ["textMuted", "bg"],
    ["textMuted", "surface"],
    ["textMuted", "surfaceRaised"],
    ["onPrimary", "primary"],
    ["onSecondary", "secondary"],
    ["onDanger", "danger"],
    ["onSuccess", "success"],
    ["onWarning", "warning"],
    ["success", "bg"],
    ["danger", "bg"],
    ["warning", "bg"],
    ["chain", "bg"],
    ["chain", "surface"],
    ["onChain", "chain"],
  ])("%s on %s meets WCAG AAA (7:1)", (fg, bg) => {
    expect(contrast(colors[fg], colors[bg])).toBeGreaterThanOrEqual(7);
  });

  it.each([
    ["borderStrong", "surface"],
    ["borderStrong", "bg"],
    ["focus", "bg"],
    ["focus", "surface"],
  ])("%s on %s meets the 3:1 non-text contrast minimum", (fg, bg) => {
    expect(contrast(colors[fg], colors[bg])).toBeGreaterThanOrEqual(3);
  });

  it("are frozen", () => {
    expect(Object.isFrozen(colors)).toBe(true);
  });
});

describe("theme.css", () => {
  const declared = Object.fromEntries(
    [...css.matchAll(/(--ct-[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  );

  it.each([
    ["colors", colors],
    ["radii", radii],
    ["space", space],
    ["font", font],
  ])("declares every %s token with the same value", (group, tokens) => {
    for (const [name, value] of Object.entries(tokens)) {
      expect(declared[cssVar(group, name)], cssVar(group, name)).toBe(value);
    }
  });

  it("declares nothing that is not a token", () => {
    const expected = new Set(
      Object.entries({ colors, radii, space, font }).flatMap(([group, tokens]) =>
        Object.keys(tokens).map((name) => cssVar(group, name)),
      ),
    );
    expect(Object.keys(declared).filter((name) => !expected.has(name))).toEqual([]);
  });

  it("opts into the dark color scheme and a visible focus ring", () => {
    expect(css).toContain("color-scheme: dark");
    expect(css).toMatch(/:focus-visible\s*\{[^}]*var\(--ct-color-focus\)/);
  });

  it("names variables in kebab case", () => {
    expect(cssVar("colors", "onPrimary")).toBe("--ct-color-on-primary");
    expect(cssVar("radii", "md")).toBe("--ct-radius-md");
  });
});
