import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FILES_PER_PAGE,
  latestReportDirs,
  listChangedFiles,
  runGate,
  touchedFlakes,
} from "./ci-touched-flake-gate.ts";
import { appendFlakyRecords, flakyRecord, FLAKY_RECORD_FILE } from "./lib/ci-flaky-records.ts";

const record = (kind: "test" | "step" | "unhandled", file: string, name = "group > test") =>
  flakyRecord(
    { kind, suite: "suites/server-unit-1", file, name, retryCount: 1, errors: ["boom"] },
    { GITHUB_JOB: "server-unit", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" },
  );

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("touched-file flake gate", () => {
  it("matches only test records in files the PR changes", () => {
    const records = [
      record("test", "/home/runner/work/f5/f5/apps/server/src/a.test.ts"),
      record("test", "D:\\a\\f5\\f5\\apps\\server\\src\\b.test.ts"),
      record("test", "/home/runner/work/f5/f5/apps/server/src/untouched.test.ts"),
      record("step", "apps/server/src/a.test.ts"),
      record("unhandled", "/home/runner/work/f5/f5/apps/server/src/a.test.ts"),
    ];
    const matches = touchedFlakes(records, [
      "apps/server/src/a.test.ts",
      "apps/server/src/b.test.ts",
      "src/untouched.test.tsx",
    ]);
    expect(matches.map((match) => match.file)).toEqual([
      "apps/server/src/a.test.ts",
      "apps/server/src/b.test.ts",
    ]);
  });

  it("pages through the PR's files and skips removed ones", async () => {
    const pages: number[] = [];
    const files = await listChangedFiles(async (page) => {
      pages.push(page);
      if (page === 1)
        return Array.from({ length: FILES_PER_PAGE }, (_, index) => ({
          filename: `f${index}.ts`,
          status: index === 0 ? "removed" : "modified",
        }));
      return [{ filename: "last.test.ts", status: "added" }];
    });
    expect(pages).toEqual([1, 2]);
    expect(files).toHaveLength(FILES_PER_PAGE);
    expect(files.at(-1)).toBe("last.test.ts");
    expect(files).not.toContain("f0.ts");
  });

  it("keeps each job's latest attempt only", () => {
    expect(
      latestReportDirs([
        "reports-browser-Linux-0-1",
        "reports-browser-Linux-0-2",
        "reports-server-unit-Linux-1-1",
        "diagnostics-browser-Linux-1",
      ]),
    ).toEqual(["reports-browser-Linux-0-2", "reports-server-unit-Linux-1-1"]);
  });

  it("fails on a touched flake in the latest attempt and passes once a rerun is clean", async () => {
    const root = mkdtempSync(join(tmpdir(), "f5-flake-gate-"));
    directories.push(root);
    const flaky = record("test", "/w/f5/apps/server/src/a.test.ts");
    appendFlakyRecords(join(root, "reports-server-unit-Linux-0-1", "suites", FLAKY_RECORD_FILE), [
      flaky,
    ]);
    const gh = async () =>
      JSON.stringify([{ filename: "apps/server/src/a.test.ts", status: "modified" }]);
    const lines: string[] = [];
    const run = () =>
      runGate({
        reports: root,
        repository: "o/r",
        pullRequest: 1,
        gh,
        write: (l) => lines.push(l),
      });
    expect(await run()).toBe(false);
    expect(lines.at(-1)).toMatch(
      /^::error file=apps\/server\/src\/a\.test\.ts,title=Flaky test in a changed file::"group > test" passed only on retry/,
    );
    // A rerun of the job uploads attempt 2 with no flaky records; attempt 1 stays.
    mkdirSync(join(root, "reports-server-unit-Linux-0-2", "suites"), { recursive: true });
    expect(await run()).toBe(true);
  });

  it("passes when flakes are only in files the PR leaves alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "f5-flake-gate-"));
    directories.push(root);
    appendFlakyRecords(join(root, "reports-browser-Linux-0-1", FLAKY_RECORD_FILE), [
      record("test", "/w/f5/apps/web/src/Other.browser.tsx"),
    ]);
    const gh = async () => JSON.stringify([{ filename: "docs/ci.md", status: "modified" }]);
    expect(
      await runGate({ reports: root, repository: "o/r", pullRequest: 1, gh, write: () => {} }),
    ).toBe(true);
  });
});
