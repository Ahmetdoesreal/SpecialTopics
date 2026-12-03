// GATE-14: the CI report of the gate e2e run, from Playwright's JUnit output.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { markdownReport, parseJunit, passed } from "./e2e/report.mjs";

// The shape Playwright 1.59 writes (trimmed): suites per spec file, a failure with a message.
const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites id="" name="" tests="4" failures="1" skipped="1" errors="0" time="61.2">
<testsuite name="offline.spec.mjs" timestamp="2027-05-14T18:00:00.000Z" hostname="chromium" tests="3" failures="1" skipped="1" time="50.5" errors="0">
<testcase name="a gate cut off from the API lets the holder in from its list &amp; syncs the entry later" classname="offline.spec.mjs" time="20.25">
<system-out><![CDATA[<testcase name="not a test">]]></system-out>
</testcase>
<testcase name="two gates: the earlier entry wins | whichever syncs first" classname="offline.spec.mjs" time="25.5">
<failure message="offline.spec.mjs:97:5 two gates
Error: expect(locator).toHaveText(expected)" type="FAILURE">
<![CDATA[  Error: expect(locator).toHaveText(expected) ]]>
</failure>
</testcase>
<testcase name="a lost answer is retried" classname="offline.spec.mjs" time="0">
<skipped>
</skipped>
</testcase>
</testsuite>
<testsuite name="checkin.spec.mjs" timestamp="2027-05-14T18:01:00.000Z" hostname="chromium" tests="1" failures="0" skipped="0" time="10.7" errors="0">
<testcase name="a valid ticket is let in once" classname="checkin.spec.mjs" time="10.7">
</testcase>
</testsuite>
</testsuites>
`;

describe("reading Playwright's JUnit file", () => {
  it("finds every test with its file, time, status and first line of the failure", () => {
    expect(parseJunit(JUNIT)).toEqual([
      {
        suite: "offline.spec.mjs",
        name: "a gate cut off from the API lets the holder in from its list & syncs the entry later",
        seconds: 20.25,
        status: "passed",
        message: null,
      },
      {
        suite: "offline.spec.mjs",
        name: "two gates: the earlier entry wins | whichever syncs first",
        seconds: 25.5,
        status: "failed",
        message: "offline.spec.mjs:97:5 two gates",
      },
      { suite: "offline.spec.mjs", name: "a lost answer is retried", seconds: 0, status: "skipped", message: null },
      { suite: "checkin.spec.mjs", name: "a valid ticket is let in once", seconds: 10.7, status: "passed", message: null },
    ]);
  });

  it("reads self-closing test cases and an empty run", () => {
    const xml = `<testsuites><testsuite name="a.spec.mjs"><testcase name="x" time="1.5"/></testsuite></testsuites>`;
    expect(parseJunit(xml)).toEqual([{ suite: "a.spec.mjs", name: "x", seconds: 1.5, status: "passed", message: null }]);
    expect(parseJunit(`<testsuites tests="0"></testsuites>`)).toEqual([]);
  });
});

describe("the Markdown report", () => {
  it("gives the verdict, a row per scenario and the failures", () => {
    const report = markdownReport(parseJunit(JUNIT));
    const lines = report.split("\n");
    expect(lines[0]).toBe("## Gate end-to-end: ❌ 1 failed");
    expect(lines[2]).toBe("2 passed · 1 failed · 1 skipped · 56.5 s");
    expect(report).toContain(
      "| ✅ | a gate cut off from the API lets the holder in from its list & syncs the entry later | offline.spec.mjs | 20.3 s |",
    );
    // A "|" in a test name does not break the table.
    expect(report).toContain("| ❌ | two gates: the earlier entry wins \\| whichever syncs first | offline.spec.mjs | 25.5 s |");
    expect(report).toContain("| ⏭️ | a lost answer is retried | offline.spec.mjs | 0.0 s |");
    expect(report).toContain("### Failures");
    expect(report).toContain("- **two gates: the earlier entry wins \\| whichever syncs first** (offline.spec.mjs): offline.spec.mjs:97:5 two gates");
    expect(report).toContain("`gate-e2e-report` artifact");
  });

  it("is green only when tests ran and none failed", () => {
    const ok = parseJunit(JUNIT).filter((c) => c.status !== "failed");
    expect(markdownReport(ok).split("\n")[0]).toBe("## Gate end-to-end: ✅ all passed");
    expect(markdownReport(ok)).not.toContain("### Failures");
    expect(passed(ok)).toBe(true);
    expect(passed(parseJunit(JUNIT))).toBe(false);
    expect(passed([])).toBe(false);
    expect(markdownReport([]).split("\n")[0]).toBe("## Gate end-to-end: ❌ no tests ran");
  });
});

describe("the command CI runs", () => {
  const script = resolve(import.meta.dirname, "e2e/report.mjs");
  const run = (file, env = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [script, file], { env: { ...process.env, ...env }, encoding: "utf8" }) };
    } catch (error) {
      return { code: error.status, out: error.stdout };
    }
  };

  it("appends the report to the job summary and fails the step when a test failed", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-e2e-report-"));
    const junit = join(dir, "junit.xml");
    const summary = join(dir, "summary.md");
    writeFileSync(junit, JUNIT);
    writeFileSync(summary, "earlier step\n");
    const failed = run(junit, { GITHUB_STEP_SUMMARY: summary });
    expect(failed.code).toBe(1);
    expect(failed.out.split("\n")[0]).toBe("## Gate end-to-end: ❌ 1 failed");
    expect(readFileSync(summary, "utf8")).toBe(`earlier step\n${failed.out}`);

    writeFileSync(junit, JUNIT.replace(/<failure[\s\S]*?<\/failure>/, ""));
    expect(run(junit, { GITHUB_STEP_SUMMARY: "" }).code).toBe(0);
  });

  it("reports a missing JUnit file as no tests, not as green", () => {
    const missing = run(join(tmpdir(), "no-such-dir", "junit.xml"), { GITHUB_STEP_SUMMARY: "" });
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("no tests ran");
  });
});
