import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cacheEntryHash, pruneTurboCache, summaryHashes } from "./ci-prune-turbo-cache.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function turboDir(cache: string[], summaries: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "turbo-prune-"));
  roots.push(root);
  mkdirSync(join(root, "cache"));
  mkdirSync(join(root, "runs"));
  for (const name of cache) writeFileSync(join(root, "cache", name), "x");
  for (const [name, summary] of Object.entries(summaries)) {
    writeFileSync(join(root, "runs", name), JSON.stringify(summary));
  }
  return root;
}

describe("pruneTurboCache", () => {
  it("keeps every file of the latest run's tasks and removes the rest", () => {
    const dir = turboDir(
      [
        "aaaa1111.tar.zst",
        "aaaa1111-meta.json",
        "aaaa1111-manifest.json",
        "bbbb2222.tar.zst",
        "bbbb2222-meta.json",
        "cccc3333.tar.zst",
      ],
      {
        "2A.json": { tasks: [{ hash: "bbbb2222" }] },
        "2B.json": { tasks: [{ hash: "aaaa1111" }, { hash: "cccc3333" }, {}] },
      },
    );
    expect(pruneTurboCache(dir)).toEqual({ kept: 4, removed: 2 });
    expect(readdirSync(join(dir, "cache")).sort()).toEqual([
      "aaaa1111-manifest.json",
      "aaaa1111-meta.json",
      "aaaa1111.tar.zst",
      "cccc3333.tar.zst",
    ]);
  });

  it("refuses to prune without a usable summary", () => {
    expect(() => pruneTurboCache(turboDir(["a.tar.zst"], {}))).toThrow("No run summary");
    expect(() => pruneTurboCache(turboDir(["a.tar.zst"], { "1.json": { tasks: [] } }))).toThrow(
      "lists no tasks",
    );
  });

  it("parses hashes and entry names", () => {
    expect([...summaryHashes({ tasks: [{ hash: "x" }, { hash: 1 }] })]).toEqual(["x"]);
    expect(summaryHashes({}).size).toBe(0);
    expect(cacheEntryHash("007bdee0272ae94a-manifest.json")).toBe("007bdee0272ae94a");
    expect(cacheEntryHash("007bdee0272ae94a.tar.zst")).toBe("007bdee0272ae94a");
  });
});
