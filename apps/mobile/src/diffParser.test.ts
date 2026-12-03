import { expect, it } from "vitest";
import { parseUnifiedDiff } from "./diffParser";

it("keeps hunk contents that resemble file headers and does not number no-newline markers", () => {
  const [file] = parseUnifiedDiff(
    [
      "diff --git a/example b/example",
      "--- a/example",
      "+++ b/example",
      "@@ -1,2 +1,2 @@",
      "--- removed",
      "\\ No newline at end of file",
      "+++ added",
      " context",
      "",
    ].join("\n"),
  );
  expect(file?.oldPath).toBe("example");
  expect(file?.newPath).toBe("example");
  expect(file?.lines.map(({ type, oldLine, newLine }) => [type, oldLine, newLine])).toEqual([
    ["hunk", null, null],
    ["delete", 1, null],
    ["meta", null, null],
    ["add", null, 1],
    ["context", 2, 2],
  ]);
});
