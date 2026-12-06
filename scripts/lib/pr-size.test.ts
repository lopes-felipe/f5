import { describe, expect, it } from "vitest";
import { effectiveLines, isTestFile, isUnreviewedFile, sizeLabel } from "./pr-size.ts";

const file = (path: string, additions: number, deletions = 0) => ({ path, additions, deletions });

describe("pr size", () => {
  it.each([
    "bun.lock",
    "apps/desktop/native/windows/Cargo.lock",
    "changes/fixed/thing.md",
    "upstream/intervals/0042.json",
    "CHANGELOG.md",
    "apps/web/src/routeTree.gen.ts",
    "packages/contracts/protocol-snapshots/12.json",
    "apps/web/public/mockServiceWorker.js",
  ])("does not count %s", (path) => expect(isUnreviewedFile(path)).toBe(true));

  it.each([
    "apps/web/src/ChatView.test.tsx",
    "apps/web/src/ChatView.browser.tsx",
    "apps/server/src/icns.testkit.ts",
    "apps/server/src/testUtils/clock.ts",
    "apps/server/integration/git/smoke/a.ts",
    "scripts/fixtures/codex-protocol/x.json",
  ])("treats %s as a test", (path) => expect(isTestFile(path)).toBe(true));

  it("excludes tests from mixed PRs and counts them in test-only PRs", () => {
    expect(
      effectiveLines([file("apps/web/src/a.ts", 20, 5), file("apps/web/src/a.test.ts", 300)]),
    ).toBe(25);
    expect(effectiveLines([file("apps/web/src/a.test.ts", 40, 2), file("bun.lock", 900)])).toBe(42);
    expect(effectiveLines([file("bun.lock", 900), file("changes/fixed/a.md", 1)])).toBe(0);
    expect(effectiveLines([])).toBe(0);
  });

  it("uses upstream's thresholds", () => {
    expect([0, 9, 10, 29, 30, 99, 100, 499, 500, 999, 1000].map(sizeLabel)).toEqual([
      "size:XS",
      "size:XS",
      "size:S",
      "size:S",
      "size:M",
      "size:M",
      "size:L",
      "size:L",
      "size:XL",
      "size:XL",
      "size:XXL",
    ]);
  });
});
