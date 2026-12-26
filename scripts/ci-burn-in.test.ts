import { describe, expect, it } from "vitest";
import {
  classify,
  INTEGRATION_REPEATS,
  MAX_FILES_PER_JOB,
  planBurnIn,
  UNIT_REPEATS,
  unitCommand,
} from "./ci-burn-in.ts";

describe("ci-burn-in", () => {
  it("classifies CI test files and skips everything else", () => {
    expect(classify("apps/web/src/components/X.browser.tsx")).toEqual({ kind: "browser" });
    expect(classify("apps/server/src/a.test.ts")).toEqual({
      kind: "unit",
      cwd: "apps/server",
      repeats: UNIT_REPEATS,
      args: [],
    });
    expect(classify("packages/shared/src/a.test.tsx")).toMatchObject({ cwd: "packages/shared" });
    expect(classify("scripts/lib/a.test.ts")).toMatchObject({ cwd: "scripts" });
    expect(classify("apps/server/integration/foo.integration.test.ts")).toMatchObject({
      repeats: INTEGRATION_REPEATS,
      args: ["--testTimeout=60000"],
    });
    expect(classify("apps/server/integration/git/smoke/Git.smoke.test.ts")).toMatchObject({
      repeats: INTEGRATION_REPEATS,
      args: [],
    });
    expect(classify("apps/server/integration/git/extended/GitCore.extended.test.ts")).toMatchObject(
      { repeats: INTEGRATION_REPEATS, args: ["--sequence.concurrent", "--maxConcurrency=4"] },
    );
    // Vitest's default include also covers plain JavaScript test files.
    expect(classify("scripts/browser-open.test.mjs")).toMatchObject({ cwd: "scripts" });
    expect(classify("apps/desktop/scripts/electron-launcher.test.mjs")).toMatchObject({
      cwd: "apps/desktop",
    });
    expect(classify("apps/web/src/editorDrafts.browser.ts")).toEqual({ kind: "browser" });
    for (const skipped of [
      "apps/server/integration/x.live.test.mjs",
      "apps/server/integration/claudeRuntime.live.test.ts",
      "apps/server/src/a.ts",
      "docs/a.test.ts",
      "a.test.ts",
      "apps/server/src/has space.test.ts",
      "apps/web/test/x.browser.tsx",
    ])
      expect(classify(skipped), skipped).toBeNull();
  });

  it("groups unit files by package and repeat settings, relative to the package", () => {
    const plan = planBurnIn([
      { file: "apps/server/src/b.test.ts", time: 3 },
      { file: "apps/server/src/a.test.ts", time: 2 },
      { file: "apps/server/integration/x.integration.test.ts", time: 1 },
      { file: "packages/shared/src/c.test.ts", time: 1 },
      { file: "apps/web/src/Y.browser.tsx", time: 1 },
      { file: "README.md", time: 9 },
    ]);
    expect(plan.unit).toEqual([
      { cwd: "apps/server", files: ["src/a.test.ts", "src/b.test.ts"], repeats: 10, args: [] },
      {
        cwd: "apps/server",
        files: ["integration/x.integration.test.ts"],
        repeats: 3,
        args: ["--testTimeout=60000"],
      },
      { cwd: "packages/shared", files: ["src/c.test.ts"], repeats: 10, args: [] },
    ]);
    expect(plan.browser).toEqual(["src/Y.browser.tsx"]);
    expect(plan.overCap).toEqual([]);
    expect(unitCommand(plan.unit[0]!)).toEqual([
      "node",
      "node_modules/vitest/vitest.mjs",
      "run",
      "src/a.test.ts",
      "src/b.test.ts",
    ]);
  });

  it("burns in the most recently modified files up to the per-job cap", () => {
    const files = Array.from({ length: MAX_FILES_PER_JOB + 2 }, (_, index) => ({
      file: `apps/server/src/f${String(index).padStart(2, "0")}.test.ts`,
      time: index,
    }));
    const browser = Array.from({ length: MAX_FILES_PER_JOB + 1 }, (_, index) => ({
      file: `apps/web/src/B${String(index).padStart(2, "0")}.browser.tsx`,
      time: index,
    }));
    const plan = planBurnIn([...files, ...browser]);
    expect(plan.unit.flatMap((group) => group.files)).toHaveLength(MAX_FILES_PER_JOB);
    expect(plan.browser).toHaveLength(MAX_FILES_PER_JOB);
    // The oldest files are the ones left out.
    expect(plan.overCap).toEqual([
      "apps/server/src/f00.test.ts",
      "apps/server/src/f01.test.ts",
      "apps/web/src/B00.browser.tsx",
    ]);
  });
});
