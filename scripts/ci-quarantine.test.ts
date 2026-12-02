import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { issueErrors, runCheck } from "./ci-quarantine.ts";
import {
  activeQuarantine,
  checkQuarantine,
  isQuarantined,
  type QuarantineEntry,
} from "./lib/ci-quarantine.ts";
import { ciTestReports, QUARANTINE_FILE } from "./lib/ci-test-reports.ts";

const entry = (overrides: Partial<QuarantineEntry> = {}): QuarantineEntry => ({
  file: "apps/web/src/components/ThreadSidebar.browser.tsx",
  test: "Thread sidebar > hides rows",
  issue: 893,
  expires: "2026-12-10",
  ...overrides,
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("CI quarantine rules", () => {
  it("rejects schema errors", () => {
    expect(checkQuarantine({}, "2026-12-02").errors).toEqual([
      "The quarantine file must be a JSON array.",
    ]);
    const { errors } = checkQuarantine(
      [
        entry({ file: "/abs/x.test.ts" }),
        entry({ file: "a/../b.test.ts" }),
        entry({ test: "" }),
        entry({ issue: 0, test: "t3" }),
        entry({ expires: "2026-02-30", test: "t4" }),
        { ...entry({ test: "t5" }), extra: true },
        "x",
      ],
      "2026-12-02",
    );
    expect(errors).toEqual([
      expect.stringContaining('Entry 0: "file"'),
      expect.stringContaining('Entry 1: "file"'),
      expect.stringContaining('Entry 2: "test"'),
      expect.stringContaining('Entry 3: "issue"'),
      expect.stringContaining('Entry 4: "expires"'),
      "Entry 5 has unknown keys: extra.",
      "Entry 6 must be an object.",
    ]);
    expect(checkQuarantine([entry(), entry()], "2026-12-02").errors).toEqual([
      "Entry 1 duplicates an earlier entry for the same test.",
    ]);
  });

  it("allows at most 14 days and only warns for expired entries", () => {
    expect(checkQuarantine([entry({ expires: "2026-12-16" })], "2026-12-02")).toEqual({
      errors: [],
      warnings: [],
    });
    expect(checkQuarantine([entry({ expires: "2026-12-17" })], "2026-12-02").errors).toEqual([
      expect.stringContaining("more than 14 days ahead (latest 2026-12-16)"),
    ]);
    const expired = checkQuarantine([entry({ expires: "2026-12-01" })], "2026-12-02");
    expect(expired.errors).toEqual([]);
    expect(expired.warnings).toEqual([expect.stringContaining("expired on 2026-12-01")]);
  });

  it("applies only valid, unexpired entries at runtime", () => {
    const today = "2026-12-02";
    const active = entry({ expires: today });
    expect(
      activeQuarantine([active, entry({ expires: "2026-12-01", test: "b" }), { bad: 1 }], today),
    ).toEqual([active]);
    expect(activeQuarantine("not json", today)).toEqual([]);
  });

  it("matches whole files or exactly one named test", () => {
    const named = [entry({ file: "scripts/x.test.ts", test: "group > one" })];
    const whole = [entry({ file: "scripts/x.test.ts", test: null })];
    expect(isQuarantined(named, "/repo/scripts/x.test.ts", "group > one")).toBe(true);
    expect(isQuarantined(named, "/repo/scripts/x.test.ts", "group > two")).toBe(false);
    expect(isQuarantined(named, "C:\\repo\\scripts\\x.test.ts", "group > one")).toBe(true);
    expect(isQuarantined(named, "/repo/other-scripts/x.test.ts", "group > one")).toBe(false);
    expect(isQuarantined(whole, "/repo/scripts/x.test.ts", "anything")).toBe(true);
  });

  it("requires every linked issue to be an open ci-flaky issue", async () => {
    const issues: Record<string, object> = {
      "1": { state: "open", labels: [{ name: "ci-flaky" }] },
      "2": { state: "closed", labels: [{ name: "ci-flaky" }] },
      "3": { state: "open", labels: [] },
      "4": { state: "open", labels: [{ name: "ci-flaky" }], pull_request: {} },
    };
    const calls: string[] = [];
    const gh = async (args: readonly string[]) => {
      calls.push(args[1]!);
      const issue = issues[args[1]!.split("/").at(-1)!];
      if (!issue) throw new Error("HTTP 404");
      return JSON.stringify(issue);
    };
    const errors = await issueErrors(
      [1, 1, 2, 3, 4, 5].map((issue) => entry({ issue, test: String(issue) })),
      "owner/repo",
      gh,
    );
    expect(calls).toHaveLength(5);
    expect(errors).toEqual([
      "#2 is closed; remove its entries.",
      "#3 is not labelled ci-flaky.",
      "#4 is a pull request, not a ci-flaky issue.",
      expect.stringContaining("#5 could not be read: HTTP 404"),
    ]);
  });

  it("fails the check for missing files and passes the committed file's shape", async () => {
    const directory = mkdtempSync(join(tmpdir(), "f5-quarantine-"));
    directories.push(directory);
    const file = join(directory, "q.json");
    writeFileSync(file, JSON.stringify([entry({ file: "missing.test.ts" })]));
    const lines: string[] = [];
    const gh = async () => JSON.stringify({ state: "open", labels: [{ name: "ci-flaky" }] });
    const ok = await runCheck({
      file,
      root: directory,
      repository: "owner/repo",
      today: "2026-12-02",
      gh,
      write: (line) => lines.push(line),
    });
    expect(ok).toBe(false);
    expect(lines.join("\n")).toContain("missing.test.ts does not exist");
    // The committed file stays schema-valid; dates and issues are checked in CI.
    const committed = JSON.parse(readFileSync(QUARANTINE_FILE, "utf8"));
    expect(
      checkQuarantine(committed, "2000-01-01").errors.filter((e) => !e.includes("days ahead")),
    ).toEqual([]);
  });
});

const vitestCli = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

describe("CI quarantine at runtime", () => {
  it("adds the setup file only when CI retries are on", () => {
    const env = { F5_CI_REPORT_DIR: "reports", F5_CI_SUITE_ID: "server-unit-1" };
    expect(ciTestReports(env).setupFiles).toEqual([
      expect.stringMatching(/ci-quarantine-setup\.ts$/),
    ]);
    expect(ciTestReports({ ...env, F5_CI_TEST_RETRY: "0" }).setupFiles).toBeUndefined();
  });

  it("gives a quarantined test three attempts and others the default two", () => {
    const directory = mkdtempSync(join(tmpdir(), "f5-quarantine-run-"));
    directories.push(directory);
    const reports = pathToFileURL(resolve(import.meta.dirname, "lib/ci-test-reports.ts")).href;
    const quarantine = join(directory, "quarantine.json");
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      quarantine,
      JSON.stringify([
        { file: "fixture.test.mjs", test: "group > quarantined", issue: 1, expires: today },
      ]),
    );
    writeFileSync(
      join(directory, "vitest.config.mjs"),
      `import { ciTestReports } from ${JSON.stringify(reports)};
const reports = ciTestReports(process.env, { quarantineFile: ${JSON.stringify(quarantine)} });
export default { test: { ...reports, globals: true, include: ["*.test.mjs"], reporters: ["default"] } };`,
    );
    // Each test fails its first two attempts: only the quarantined one can pass.
    writeFileSync(
      join(directory, "fixture.test.mjs"),
      `const attempts = {};
const flaky = (name) => () => { attempts[name] = (attempts[name] ?? 0) + 1; if (attempts[name] < 3) throw new Error(name + " attempt " + attempts[name]); };
describe("group", () => {
  test("quarantined", flaky("quarantined"));
  test("not quarantined", flaky("not quarantined"));
});`,
    );
    const result = spawnSync(
      process.execPath,
      [vitestCli, "run", "--root", directory, "--config", join(directory, "vitest.config.mjs")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          SystemRoot: process.env.SystemRoot,
          F5_CI_REPORT_DIR: join(directory, "reports"),
          F5_CI_SUITE_ID: "fixture",
          F5_CI_TEST_RETRY: "1",
          NO_COLOR: "1",
        },
      },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(/✓ quarantined .*\(retry x2\)/);
    expect(output).toMatch(/× not quarantined .*\(retry x1\)/);
  });
});
