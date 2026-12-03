// GATE-14: the gate end-to-end run as a short Markdown report, from Playwright's
// JUnit output. CI writes it to the job summary ($GITHUB_STEP_SUMMARY); locally:
//
//   node tests/gate/e2e/report.mjs test-results/gate-e2e/junit.xml
//
// No XML library: Playwright's JUnit file is flat (testsuites > testsuite >
// testcase, with failure/skipped children), so a few regular expressions read it.
import { readFileSync, appendFileSync } from "node:fs";

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
const unescape = (text) => text.replace(/&(lt|gt|quot|apos|amp);/g, (m) => ENTITIES[m]);

function attributes(tag) {
  const found = {};
  for (const [, name, value] of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) found[name] = unescape(value);
  return found;
}

/** [{ suite, name, seconds, status: "passed"|"failed"|"skipped", message }] from JUnit XML. */
export function parseJunit(xml) {
  const cases = [];
  for (const suite of xml.matchAll(/<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/g)) {
    const suiteName = attributes(suite[1]).name ?? "";
    for (const test of suite[2].matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const attrs = attributes(test[1]);
      const body = test[2] ?? "";
      const failure = body.match(/<(failure|error)\b([^>]*)>/);
      const status = failure ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed";
      cases.push({
        suite: suiteName,
        name: attrs.name ?? "",
        seconds: Number(attrs.time ?? 0),
        status,
        message: failure ? (attributes(failure[2]).message ?? "").split("\n")[0] : null,
      });
    }
  }
  return cases;
}

const ICON = { passed: "✅", failed: "❌", skipped: "⏭️" };
const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The Markdown report: a verdict line, a table of every scenario, and the failures. */
export function markdownReport(cases, { title = "Gate end-to-end" } = {}) {
  const count = (status) => cases.filter((c) => c.status === status).length;
  const total = cases.reduce((sum, c) => sum + c.seconds, 0);
  const failed = count("failed");
  const verdict = cases.length === 0 ? "❌ no tests ran" : failed > 0 ? `❌ ${failed} failed` : "✅ all passed";
  const lines = [
    `## ${title}: ${verdict}`,
    "",
    `${count("passed")} passed · ${failed} failed · ${count("skipped")} skipped · ${total.toFixed(1)} s`,
    "",
    "| | Scenario | File | Time |",
    "| --- | --- | --- | ---: |",
    ...cases.map((c) => `| ${ICON[c.status]} | ${cell(c.name)} | ${cell(c.suite)} | ${c.seconds.toFixed(1)} s |`),
  ];
  const failures = cases.filter((c) => c.status === "failed");
  if (failures.length > 0) {
    lines.push("", "### Failures", "");
    for (const c of failures) lines.push(`- **${cell(c.name)}** (${cell(c.suite)}): ${cell(c.message || "failed")}`);
    lines.push("", "The HTML report and traces are in the run's `gate-e2e-report` artifact.");
  }
  return `${lines.join("\n")}\n`;
}

/** True when the run counts as green: something ran and nothing failed. */
export function passed(cases) {
  return cases.length > 0 && cases.every((c) => c.status !== "failed");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file = "test-results/gate-e2e/junit.xml"] = process.argv.slice(2);
  let cases = [];
  try {
    cases = parseJunit(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`cannot read ${file}: ${error.message}`);
  }
  const report = markdownReport(cases);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  process.stdout.write(report);
  process.exitCode = passed(cases) ? 0 : 1;
}
