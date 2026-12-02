import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FILES_PER_PAGE,
  latestReports,
  listChangedFiles,
  type RunArtifact,
  runGate,
  touchedFlakes,
} from "./ci-touched-flake-gate.ts";
import {
  appendFlakyRecords,
  type FlakyRecord,
  flakyRecord,
  FLAKY_RECORD_FILE,
} from "./lib/ci-flaky-records.ts";
import type { Gh } from "./lib/github-cli.ts";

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

/** A run whose artifacts hold the given flaky records, and a PR changing `changed`. */
function harness(artifacts: (RunArtifact & { records?: FlakyRecord[] })[], changed: string[]) {
  const root = mkdtempSync(join(tmpdir(), "f5-flake-gate-"));
  directories.push(root);
  const downloaded: string[] = [];
  const gh: Gh = async (args) => {
    const path = args.at(-1)!;
    if (path.includes("/artifacts"))
      return JSON.stringify([
        { artifacts: artifacts.map(({ name, expired }) => ({ name, expired })) },
      ]);
    if (path.includes("/files?"))
      return JSON.stringify(changed.map((filename) => ({ filename, status: "modified" })));
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const download = async (name: string, dir: string) => {
    downloaded.push(name);
    appendFlakyRecords(
      join(dir, "suites", FLAKY_RECORD_FILE),
      artifacts.find((artifact) => artifact.name === name)?.records ?? [],
    );
  };
  const lines: string[] = [];
  const run = (quarantine = []) =>
    runGate({
      root,
      repository: "o/f5",
      runId: "9",
      pullRequest: 1,
      quarantine,
      gh,
      download,
      write: (line) => lines.push(line),
    });
  return { run, lines, downloaded };
}

describe("touched-file flake gate", () => {
  it("matches only unquarantined test records in files the PR changes", () => {
    const records = [
      record("test", "/home/runner/work/f5/f5/apps/server/src/a.test.ts"),
      record("test", "D:\\a\\f5\\f5\\apps\\server\\src\\b.test.ts"),
      record("test", "/home/runner/work/f5/f5/apps/server/src/untouched.test.ts"),
      record("test", "/home/runner/work/f5/f5/apps/server/src/q.test.ts", "known > flake"),
      record("step", "apps/server/src/a.test.ts"),
      record("unhandled", "/home/runner/work/f5/f5/apps/server/src/a.test.ts"),
    ];
    const matches = touchedFlakes(
      records,
      [
        "apps/server/src/a.test.ts",
        "apps/server/src/b.test.ts",
        "apps/server/src/q.test.ts",
        "src/untouched.test.tsx",
      ],
      "f5",
      [
        {
          file: "apps/server/src/q.test.ts",
          test: "known > flake",
          issue: 1,
          expires: "2099-01-01",
        },
      ],
    );
    expect(matches.map((match) => match.file)).toEqual([
      "apps/server/src/a.test.ts",
      "apps/server/src/b.test.ts",
    ]);
  });

  it("compares repository-relative paths exactly, not by suffix", () => {
    const nested = record("test", "/home/runner/work/f5/f5/scripts/gate.test.ts");
    // A root-level file with the same name neither trips the gate for scripts/...
    expect(touchedFlakes([nested], ["gate.test.ts"], "f5")).toEqual([]);
    // ...nor does a root-level quarantine entry exempt scripts/gate.test.ts.
    const rootEntry = { file: "gate.test.ts", test: null, issue: 1, expires: "2099-01-01" };
    expect(
      touchedFlakes([nested], ["scripts/gate.test.ts"], "f5", [rootEntry]).map((m) => m.file),
    ).toEqual(["scripts/gate.test.ts"]);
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
      latestReports([
        { name: "reports-browser-Linux-0-1" },
        { name: "reports-browser-Linux-0-2" },
        { name: "reports-server-unit-Linux-1-1" },
        { name: "diagnostics-browser-Linux-1" },
      ]).map((artifact) => artifact.name),
    ).toEqual(["reports-browser-Linux-0-2", "reports-server-unit-Linux-1-1"]);
  });

  it("fails on a touched flake in the latest attempt and passes once a rerun is clean", async () => {
    const flaky = record("test", "/w/f5/f5/apps/server/src/a.test.ts");
    const first = harness(
      [{ name: "reports-server-unit-Linux-0-1", expired: false, records: [flaky] }],
      ["apps/server/src/a.test.ts"],
    );
    expect(await first.run()).toBe(false);
    expect(first.lines.at(-1)).toMatch(
      /^::error file=apps\/server\/src\/a\.test\.ts,title=Flaky test in a changed file::"group > test" passed only on retry/,
    );
    // A rerun of the job uploads attempt 2 with no flaky records; attempt 1 stays.
    const rerun = harness(
      [
        { name: "reports-server-unit-Linux-0-1", expired: false, records: [flaky] },
        { name: "reports-server-unit-Linux-0-2", expired: false, records: [] },
      ],
      ["apps/server/src/a.test.ts"],
    );
    expect(await rerun.run()).toBe(true);
    expect(rerun.downloaded).toEqual(["reports-server-unit-Linux-0-2"]);
  });

  it("exempts quarantined tests, including in files the PR changes", async () => {
    const gate = harness(
      [
        {
          name: "reports-browser-Linux-0-1",
          expired: false,
          records: [record("test", "/w/f5/f5/apps/web/src/S.browser.tsx", "sidebar > flake")],
        },
      ],
      ["apps/web/src/S.browser.tsx"],
    );
    const quarantine = [
      {
        file: "apps/web/src/S.browser.tsx",
        test: "sidebar > flake",
        issue: 1,
        expires: "2099-01-01",
      },
    ];
    expect(await gate.run(quarantine as never)).toBe(true);
  });

  it("fails with a rerun hint when a job's latest reports expired, never passing silently", async () => {
    const gate = harness(
      [
        { name: "reports-test-Linux-0-1", expired: true },
        { name: "reports-browser-Linux-0-1", expired: false },
      ],
      [],
    );
    expect(await gate.run()).toBe(false);
    expect(gate.lines.join("\n")).toContain("Test reports expired for reports-test-Linux-0-1");
    expect(gate.downloaded).toEqual([]);
  });

  it("passes a run with no reports and flakes only in untouched files", async () => {
    expect(await harness([], ["docs/ci.md"]).run()).toBe(true);
    const gate = harness(
      [
        {
          name: "reports-browser-Linux-0-1",
          expired: false,
          records: [record("test", "/w/f5/f5/apps/web/src/Other.browser.tsx")],
        },
      ],
      ["docs/ci.md"],
    );
    expect(await gate.run()).toBe(true);
  });

  it("escapes test names in annotations", async () => {
    const gate = harness(
      [
        {
          name: "reports-test-Linux-0-1",
          expired: false,
          records: [record("test", "/w/f5/f5/scripts/a.test.ts", "line\nbreak 100%")],
        },
      ],
      ["scripts/a.test.ts"],
    );
    expect(await gate.run()).toBe(false);
    expect(gate.lines.at(-1)).toContain('"line%0Abreak 100%25" passed only on retry');
  });
});
