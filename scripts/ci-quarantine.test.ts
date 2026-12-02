import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { issueErrors, liveChecksStrict, runCheck } from "./ci-quarantine.ts";
import {
  activeQuarantine,
  checkQuarantine,
  isQuarantined,
  repoRelative,
  type QuarantineEntry,
  raiseRetry,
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
    expect(isQuarantined(named, "scripts/x.test.ts", "group > one")).toBe(true);
    expect(isQuarantined(named, "scripts/x.test.ts", "group > two")).toBe(false);
    expect(isQuarantined(named, "scripts\\x.test.ts", "group > one")).toBe(true);
    expect(isQuarantined(named, "other-scripts/x.test.ts", "group > one")).toBe(false);
    expect(isQuarantined(whole, "scripts/x.test.ts", "anything")).toBe(true);
    // Exact paths only: a root-level entry does not cover a nested file of that name.
    const rootLevel = [entry({ file: "x.test.ts", test: null })];
    expect(isQuarantined(rootLevel, "scripts/x.test.ts", "anything")).toBe(false);
  });

  it("makes absolute paths repository-relative", () => {
    expect(repoRelative("/repo/scripts/x.test.ts", "/repo")).toBe("scripts/x.test.ts");
    expect(repoRelative("/repo/scripts/x.test.ts", "/repo/")).toBe("scripts/x.test.ts");
    expect(repoRelative("d:/a/f5/f5/apps/x.test.ts", "D:\\a\\f5\\f5\\")).toBe("apps/x.test.ts");
    expect(repoRelative("/repository/x.test.ts", "/repo")).toBe("/repository/x.test.ts");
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
    const errors = await issueErrors([1, 1, 2, 3, 4, 5], "owner/repo", gh);
    expect(calls).toHaveLength(5);
    expect(errors).toEqual([
      "#2 is closed; remove its entries.",
      "#3 is not labelled ci-flaky.",
      "#4 is a pull request, not a ci-flaky issue.",
      expect.stringContaining("#5 could not be read: HTTP 404"),
    ]);
  });

  it("rejects out-of-range dates instead of throwing", () => {
    for (const expires of ["2026-13-01", "2026-01-32", "2026-00-10"]) {
      expect(checkQuarantine([entry({ expires })], "2026-12-02").errors, expires).toEqual([
        'Entry 0: "expires" must be a YYYY-MM-DD date.',
      ]);
      expect(activeQuarantine([entry({ expires })], "2026-12-02"), expires).toEqual([]);
    }
  });

  it("raises a count or object retry without dropping its other options", () => {
    expect(raiseRetry(undefined)).toBe(2);
    expect(raiseRetry(1)).toBe(2);
    expect(raiseRetry(3)).toBe(3);
    expect(raiseRetry({ count: 1, delay: 100 })).toEqual({ count: 2, delay: 100 });
    expect(raiseRetry({ delay: 5 })).toEqual({ count: 2, delay: 5 });
  });

  const runFixtureCheck = async (entries: unknown[], strict: boolean, issue: object) => {
    const directory = mkdtempSync(join(tmpdir(), "f5-quarantine-"));
    directories.push(directory);
    const file = join(directory, "q.json");
    writeFileSync(join(directory, "present.test.ts"), "");
    writeFileSync(file, JSON.stringify(entries));
    const lines: string[] = [];
    const calls: string[] = [];
    const ok = await runCheck({
      file,
      root: directory,
      repository: "owner/repo",
      today: "2026-12-02",
      strict,
      gh: async (args) => {
        calls.push(args[1]!);
        return JSON.stringify(issue);
      },
      write: (line) => lines.push(line),
    });
    return { ok, output: lines.join("\n"), calls };
  };
  const openIssue = { state: "open", labels: [{ name: "ci-flaky" }] };

  it("fails live problems only on a PR that edits the file, and warns elsewhere", async () => {
    const missing = [entry({ file: "missing.test.ts" })];
    const strict = await runFixtureCheck(missing, true, openIssue);
    expect(strict.ok).toBe(false);
    expect(strict.output).toContain("::error file=.github/ci-quarantine.json");
    expect(strict.output).toContain("missing.test.ts does not exist");
    // A merged fix closes the issue on main: the next run must not go red.
    const closed = [entry({ file: "present.test.ts" })];
    const push = await runFixtureCheck(closed, false, { ...openIssue, state: "closed" });
    expect(push.ok).toBe(true);
    expect(push.output).toContain("::warning file=.github/ci-quarantine.json");
    expect(push.output).toContain("#893 is closed");
    const pr = await runFixtureCheck(closed, true, { ...openIssue, state: "closed" });
    expect(pr.ok).toBe(false);
  });

  it("skips live checks for expired entries and still fails schema errors everywhere", async () => {
    const expired = await runFixtureCheck(
      [entry({ file: "missing.test.ts", expires: "2026-11-01" })],
      true,
      { state: "closed" },
    );
    expect(expired.ok).toBe(true);
    expect(expired.calls).toEqual([]);
    expect(expired.output).toContain("expired on 2026-11-01");
    expect((await runFixtureCheck([entry({ expires: "2027-01-01" })], false, openIssue)).ok).toBe(
      false,
    );
  });

  it("is strict only on pull requests that change the quarantine file", () => {
    const pr = { GITHUB_EVENT_NAME: "pull_request" };
    expect(liveChecksStrict(pr, () => [".github/ci-quarantine.json", "a.ts"])).toBe(true);
    expect(liveChecksStrict(pr, () => ["a.ts"])).toBe(false);
    expect(
      liveChecksStrict({ GITHUB_EVENT_NAME: "push" }, () => [".github/ci-quarantine.json"]),
    ).toBe(false);
    expect(
      liveChecksStrict(pr, () => {
        throw new Error("no merge base");
      }),
    ).toBe(true);
  });

  it("keeps the committed file schema-valid", () => {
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
  it("adds the setup file when CI retries are on or burn-in asks for it", () => {
    const env = { F5_CI_REPORT_DIR: "reports", F5_CI_SUITE_ID: "server-unit-1" };
    const setup = [expect.stringMatching(/ci-quarantine-setup\.ts$/)];
    expect(ciTestReports(env).setupFiles).toEqual(setup);
    // Repro runs turn retries off and must see every test's own outcome.
    expect(ciTestReports({ ...env, F5_CI_TEST_RETRY: "0" }).setupFiles).toBeUndefined();
    expect(ciTestReports({}).setupFiles).toBeUndefined();
    // Burn-in: no reports and no global retry, but quarantined tests keep extra attempts.
    expect(ciTestReports({ F5_CI_QUARANTINE: "1" })).toEqual({
      setupFiles: setup,
      provide: { f5Quarantine: expect.any(Array), f5RepoRoot: expect.any(String) },
    });
    expect(
      ciTestReports({ ...env, F5_CI_TEST_RETRY: "0", F5_CI_QUARANTINE: "1" }).setupFiles,
    ).toEqual(setup);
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
const reports = ciTestReports(process.env, {
  quarantineFile: ${JSON.stringify(quarantine)},
  root: ${JSON.stringify(directory)},
});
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
    const run = (env: NodeJS.ProcessEnv) => {
      const result = spawnSync(
        process.execPath,
        [vitestCli, "run", "--root", directory, "--config", join(directory, "vitest.config.mjs")],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            SystemRoot: process.env.SystemRoot,
            NO_COLOR: "1",
            ...env,
          },
        },
      );
      return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
    };
    const ci = run({
      F5_CI_REPORT_DIR: join(directory, "reports"),
      F5_CI_SUITE_ID: "fixture",
      F5_CI_TEST_RETRY: "1",
    });
    expect(ci.status, ci.output).not.toBe(0);
    expect(ci.output).toMatch(/✓ quarantined .*\(retry x2\)/);
    expect(ci.output).toMatch(/× not quarantined .*\(retry x1\)/);
    // Burn-in (as ci-repeat runs it): retries off, but the quarantine still applies.
    const burnIn = run({ F5_CI_TEST_RETRY: "0", F5_CI_QUARANTINE: "1" });
    expect(burnIn.status, burnIn.output).not.toBe(0);
    expect(burnIn.output).toMatch(/✓ quarantined .*\(retry x2\)/);
    expect(burnIn.output).toMatch(/× not quarantined/);
    expect(burnIn.output).not.toMatch(/× not quarantined .*\(retry/);
  });
});
