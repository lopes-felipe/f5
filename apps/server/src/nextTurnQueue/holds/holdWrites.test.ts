import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps live writes to the hold journal in the queue store", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const writes =
    /\b(?:insert(?:\s+or\s+\w+)?\s+into|update|delete\s+from)\s+["`]?next_turn_queue_holds\b/i;
  const violations: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (
      relative.startsWith("persistence/Migrations/") ||
      relative === "nextTurnQueue/Layers/queueHolds.ts"
    )
      continue;
    if (writes.test(await readFile(file, "utf8"))) violations.push(relative);
  }
  expect(violations).toEqual([]);
});
