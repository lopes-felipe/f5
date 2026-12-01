import { expect, it } from "vitest";
import { parseUnifiedDiff } from "../../diffParser";
import { gutterDigits, hunkIndices, summarizeFile } from "./review";

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -98,3 +98,4 @@",
  " keep",
  "-old",
  "+new",
  "+more",
  "diff --git a/src/b.ts b/src/b.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/b.ts",
  "@@ -0,0 +1,1 @@",
  "+created",
  "diff --git a/old.ts b/new.ts",
  "--- a/old.ts",
  "+++ b/new.ts",
  "@@ -1,1 +1,1 @@",
  "-x",
  "+y",
].join("\n");

it("summarizes change kind and line counts per file", () => {
  const [modified, added, renamed] = parseUnifiedDiff(patch).map(summarizeFile);
  expect(modified).toMatchObject({
    path: "src/a.ts",
    kind: "modified",
    additions: 2,
    deletions: 1,
  });
  expect(added).toMatchObject({ path: "src/b.ts", kind: "added", additions: 1, deletions: 0 });
  expect(renamed).toMatchObject({ path: "new.ts", previousPath: "old.ts", kind: "renamed" });
});

it("sizes the gutter and finds hunk headers", () => {
  const [file] = parseUnifiedDiff(patch);
  expect(gutterDigits(file!)).toBe(3);
  expect(hunkIndices(file!)).toEqual([0]);
});
