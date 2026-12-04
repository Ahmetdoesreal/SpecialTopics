// MODEL-13: every packages/ui component, screenshot against a committed baseline, and
// axe in a real browser, where colour contrast can be measured (jsdom cannot).
import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";

const require = createRequire(import.meta.url);
const AXE = require.resolve("axe-core/axe.min.js");
const SHOTS = ["buttons", "fields", "fields-invalid", "notices", "card", "table", "chain", "qr"];
const VIEWPORTS = { desktop: { width: 800, height: 900 }, phone: { width: 360, height: 780 } };

async function open(page, viewport) {
  await page.setViewportSize(VIEWPORTS[viewport]);
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator("[data-shot]")).toHaveCount(SHOTS.length);
}

for (const viewport of Object.keys(VIEWPORTS)) {
  test.describe(viewport, () => {
    for (const shot of SHOTS) {
      test(`${shot} looks as before`, async ({ page }) => {
        await open(page, viewport);
        await expect(page.locator(`[data-shot="${shot}"]`)).toHaveScreenshot(`${shot}-${viewport}.png`);
      });
    }
  });
}

test("on a phone the table turns rows into labelled cards", async ({ page }) => {
  await open(page, "phone");
  const cell = page.locator('[data-shot="table"] td').first();
  await expect(cell).toHaveAttribute("data-label", "p50");
  expect(await cell.evaluate((td) => getComputedStyle(td).display)).toBe("grid");
  expect(await cell.evaluate((td) => getComputedStyle(td, "::before").content)).toBe('"p50"');
  await open(page, "desktop");
  expect(await cell.evaluate((td) => getComputedStyle(td).display)).toBe("table-cell");
});

test("keyboard focus shows the focus ring", async ({ page }) => {
  await open(page, "desktop");
  await page.keyboard.press("Tab");
  const focused = page.locator(":focus");
  await expect(focused).toHaveText("Mint başlat");
  expect(await focused.evaluate((el) => getComputedStyle(el).outlineWidth)).toBe("3px");
  await expect(page.locator('[data-shot="buttons"] .gallery__row')).toHaveScreenshot("buttons-focus.png");
});

test("every control is at least 44 px tall and every checkbox 24 px", async ({ page }) => {
  await open(page, "phone");
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("button, input:not([type=checkbox]), select, textarea, label.ct-check__label")]
      .map((el) => ({ text: el.textContent || el.getAttribute("aria-label") || el.tagName, h: el.getBoundingClientRect().height }))
      .filter(({ h }) => h < 44),
  );
  expect(small).toEqual([]);
  const boxes = await page.locator(".ct-check__box").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
  expect(boxes.every((w) => w >= 24)).toBe(true);
});

test("Windows high contrast keeps notices outlined", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await open(page, "desktop");
  const notice = page.locator(".ct-notice").first();
  expect(await notice.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe("solid");
  await expect(page.locator('[data-shot="notices"]')).toHaveScreenshot("notices-forced-colors.png");
});

test("reduced motion stops transitions and animations an app adds", async ({ page }) => {
  const appStyle = ".ct-button { transition: transform 400ms; animation: spin 2s infinite; }";
  for (const [motion, expected] of [
    ["no-preference", 0.4],
    ["reduce", 0],
  ]) {
    await page.emulateMedia({ reducedMotion: motion });
    await open(page, "desktop");
    await page.addStyleTag({ content: appStyle });
    const [transition, animation] = await page
      .locator(".ct-button")
      .first()
      .evaluate((el) => [getComputedStyle(el).transitionDuration, getComputedStyle(el).animationDuration]);
    expect(parseFloat(transition), motion).toBeCloseTo(expected, 3);
    if (motion === "reduce") expect(parseFloat(animation)).toBeLessThan(0.001);
  }
});

for (const viewport of Object.keys(VIEWPORTS)) {
  test(`axe finds nothing, colour contrast included (${viewport})`, async ({ page }) => {
    await open(page, viewport);
    await page.addScriptTag({ path: AXE });
    const violations = await page.evaluate(async () => {
      const result = await window.axe.run(document, {
        runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
      });
      return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    });
    expect(violations).toEqual([]);
  });
}
