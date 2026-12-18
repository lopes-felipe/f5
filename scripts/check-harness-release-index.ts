import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const index = readFileSync(
  new URL("../docs/reviews/harness-release-index.md", import.meta.url),
  "utf8",
);
const versions = new Set<string>();
let total = 0;
for (const row of index.split("\n")) {
  const [heading, count, ...columns] = row
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  const version = heading?.match(/^\[?(\d+\.\d+\.\d+)/)?.[1];
  if (!version || columns.length !== 4) continue;
  assert(!versions.has(version), "Duplicate version " + version);
  versions.add(version);
  assert(count && /^\d+$/.test(count), version);
  const seen = new Set<number>();
  for (const column of columns) {
    if (column === "—") continue;
    for (const token of column.split(", ")) {
      assert(/^\d+(?:–\d+)?$/.test(token), version + " invalid range " + token);
      const [start = 0, end = start] = token.split("–").map(Number);
      assert(
        start > 0 && end >= start && end <= Number(count),
        version + " invalid bounds " + token,
      );
      for (let n = start; n <= end; n++) {
        assert(!seen.has(n), version + " duplicate " + n);
        seen.add(n);
      }
    }
  }
  assert.equal(seen.size, Number(count), version + " missing entries");
  total += seen.size;
}
assert.equal(versions.size, 78);
assert.equal(total, 5151);
console.log("Verified", total, "entries across", versions.size, "versions.");
