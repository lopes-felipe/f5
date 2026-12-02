import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FLAKY_RECORD_FILE, type FlakyRecord } from "./ci-test-reports.ts";

export {
  appendFlakyRecords,
  FAILURE_RECORD_FILE,
  FLAKY_RECORD_FILE,
  type FlakyRecord,
  flakyRecord,
  MAX_FLAKY_ERROR_BYTES,
  truncateUtf8,
} from "./ci-test-reports.ts";

/** GitHub checks out to `<work>/<repo>/<repo>/`; keep the repository-relative part. */
export function workspaceRelative(path: string, repoName: string): string {
  const normalized = path.replaceAll("\\", "/");
  const marker = `/${repoName}/${repoName}/`;
  const index = normalized.indexOf(marker);
  return index === -1 ? normalized : normalized.slice(index + marker.length);
}

const isString = (value: unknown): value is string => typeof value === "string";

/** Validate rather than trust: these files also arrive as downloaded artifacts. */
export function parseFlakyRecord(line: string): FlakyRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !["test", "step", "unhandled", "step-failure"].includes(record.kind as string) ||
    !["suite", "file", "name", "os", "job", "runId", "runAttempt"].every((key) =>
      isString(record[key]),
    ) ||
    !Number.isSafeInteger(record.retryCount) ||
    !Array.isArray(record.errors) ||
    !record.errors.every(isString)
  )
    return undefined;
  return record as unknown as FlakyRecord;
}

/** Every record in `fileName` files below `directory`, in a stable path order. */
export function readFlakyRecords(
  directory: string,
  fileName: string = FLAKY_RECORD_FILE,
): FlakyRecord[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name === fileName) files.push(path);
    }
  };
  walk(directory);
  return files.sort().flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .flatMap((line) => parseFlakyRecord(line) ?? []),
  );
}
