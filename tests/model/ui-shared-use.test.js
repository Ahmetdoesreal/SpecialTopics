// MODEL-13: the four apps build their screens from packages/ui instead of their own
// buttons, tables, textareas and checkboxes, so accessibility fixes land everywhere.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as ui from "../../packages/ui/src/index.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const APPS = ["organizer-panel", "gate-scanner", "wallet", "reports"];

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(jsx?|mjs)$/.test(name) ? [path] : [];
  });
}

const HAND_ROLLED = [
  [/<button[\s>]/, "Button"],
  [/<table[\s>]/, "Table"],
  [/<textarea[\s>]/, "TextAreaField"],
  [/type="checkbox"/, "CheckboxField"],
  [/<select[\s>]/, "SelectField"],
];

describe.each(APPS)("apps/%s", (app) => {
  const files = sources(join(ROOT, "apps", app, "src"));

  it("loads the shared theme and component styles", () => {
    const main = readFileSync(join(ROOT, "apps", app, "src", "main.jsx"), "utf8");
    expect(main).toContain('import "@campus-tickets/ui/theme.css"');
    expect(main).toContain('import "@campus-tickets/ui/components.css"');
  });

  it("uses packages/ui for buttons, tables, text areas, checkboxes and selects", () => {
    const found = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const [pattern, component] of HAND_ROLLED) {
        if (pattern.test(text)) found.push(`${relative(ROOT, file)}: use ${component}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("imports only names packages/ui exports", () => {
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const [, names] of text.matchAll(/import \{([^}]*)\} from "@campus-tickets\/ui"/g)) {
        for (const name of names.split(",").map((n) => n.trim()).filter(Boolean)) {
          expect(ui, `${relative(ROOT, file)} imports ${name}`).toHaveProperty(name);
        }
      }
    }
  });
});

it("every app imports from packages/ui", () => {
  for (const app of APPS) {
    const users = sources(join(ROOT, "apps", app, "src")).filter((f) =>
      readFileSync(f, "utf8").includes('from "@campus-tickets/ui"'),
    );
    expect(users.length, app).toBeGreaterThan(3);
  }
});
