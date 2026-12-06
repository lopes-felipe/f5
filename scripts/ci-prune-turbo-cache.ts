// Keeps only the Turbo cache entries the latest run used, before CI saves the cache. Each main
// push restores the previous cache and adds its own outputs; without pruning, every saved entry
// would carry all earlier ones and grow until bun.lock changes.
//
//   node scripts/ci-prune-turbo-cache.ts [.turbo]     after `turbo run ... --summarize`
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Task hashes from a `turbo run --summarize` run summary. */
export function summaryHashes(summary: unknown): Set<string> {
  const tasks = (summary as { tasks?: { hash?: unknown }[] }).tasks ?? [];
  return new Set(
    tasks.map((task) => task.hash).filter((hash): hash is string => typeof hash === "string"),
  );
}

/** The task hash a cache file belongs to: `<hash>.tar.zst`, `<hash>-meta.json`, ... */
export const cacheEntryHash = (name: string) => name.split(/[.-]/, 1)[0]!;

export function pruneTurboCache(turboDir: string): { kept: number; removed: number } {
  const runsDir = join(turboDir, "runs");
  const latest = readdirSync(runsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(runsDir, name))
    .sort()
    .at(-1);
  if (!latest) throw new Error(`No run summary in ${runsDir}; run turbo with --summarize`);
  const keep = summaryHashes(JSON.parse(readFileSync(latest, "utf8")));
  // An empty summary would wipe the cache; keep it instead.
  if (keep.size === 0) throw new Error(`${latest} lists no tasks`);
  const cacheDir = join(turboDir, "cache");
  let kept = 0;
  let removed = 0;
  for (const name of readdirSync(cacheDir)) {
    if (keep.has(cacheEntryHash(name))) {
      kept++;
    } else {
      rmSync(join(cacheDir, name), { recursive: true, force: true });
      removed++;
    }
  }
  return { kept, removed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { kept, removed } = pruneTurboCache(process.argv[2] ?? ".turbo");
  console.log(`Turbo cache: kept ${kept} file(s), removed ${removed}.`);
}
