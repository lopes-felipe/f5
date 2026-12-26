// Retry-only quarantine for known flakes (`.github/ci-quarantine.json`). A listed test
// still runs and still fails CI; it only gets more CI attempts while its fix lands.
// No imports: the CI setup file loads this module inside browser test runs too.

/** CI attempts after the first for a quarantined test: three attempts in total. */
export const QUARANTINE_RETRY = 2;
/** An entry may expire at most this many days after the day it is checked. */
export const MAX_QUARANTINE_DAYS = 14;

export interface QuarantineEntry {
  /** Repository-relative path with `/` separators. */
  file: string;
  /** Vitest full name (`describe > test`), or `null` for every test in the file. */
  test: string | null;
  /** The open `ci-flaky` issue that tracks the fix. */
  issue: number;
  /** Last UTC day (YYYY-MM-DD) the entry applies. */
  expires: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const validDate = (value: string) => {
  if (!DATE.test(value)) return false;
  // `2026-13-01` is an Invalid Date, whose toISOString() throws; `2026-02-30` rolls over.
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

/** Vitest's `retry` is a count or `{ count, delay, condition }`; keep the other fields. */
export type TestRetry = number | { count?: number; [key: string]: unknown } | undefined;

export function raiseRetry(retry: TestRetry, minimum: number = QUARANTINE_RETRY): TestRetry {
  if (retry && typeof retry === "object")
    return { ...retry, count: Math.max(retry.count ?? 0, minimum) };
  return Math.max(retry ?? 0, minimum);
}

/** UTC calendar day, the unit `expires` is written in. */
export const utcDay = (now: Date) => now.toISOString().slice(0, 10);

const addDays = (day: string, days: number) =>
  utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000));

/** Schema errors for a parsed quarantine file, one message per problem. */
export function quarantineSchemaErrors(value: unknown): string[] {
  if (!Array.isArray(value)) return ["The quarantine file must be a JSON array."];
  const errors: string[] = [];
  const seen = new Set<string>();
  value.forEach((entry: unknown, index) => {
    const at = `Entry ${index}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${at} must be an object.`);
      return;
    }
    const record = entry as Record<string, unknown>;
    const extra = Object.keys(record).filter(
      (key) => !["file", "test", "issue", "expires"].includes(key),
    );
    if (extra.length) errors.push(`${at} has unknown keys: ${extra.join(", ")}.`);
    const { file, test, issue, expires } = record;
    if (
      typeof file !== "string" ||
      !file ||
      file.startsWith("/") ||
      file.includes("\\") ||
      file.split("/").some((part) => part === ".." || part === "." || part === "")
    )
      errors.push(`${at}: "file" must be a repository-relative path with / separators.`);
    if (test !== null && (typeof test !== "string" || !test.trim()))
      errors.push(`${at}: "test" must be a Vitest full name or null for the whole file.`);
    if (!Number.isSafeInteger(issue) || (issue as number) < 1)
      errors.push(`${at}: "issue" must be a ci-flaky issue number.`);
    if (typeof expires !== "string" || !validDate(expires))
      errors.push(`${at}: "expires" must be a YYYY-MM-DD date.`);
    const key = `${String(file)}\0${String(test)}`;
    if (seen.has(key)) errors.push(`${at} duplicates an earlier entry for the same test.`);
    seen.add(key);
  });
  return errors;
}

export interface QuarantineReport {
  errors: string[];
  /** Expired entries: ignored at runtime, so they only warn. */
  warnings: string[];
}

/** Everything `ci-quarantine.ts --check` enforces without the network. */
export function checkQuarantine(value: unknown, today: string): QuarantineReport {
  const errors = quarantineSchemaErrors(value);
  if (errors.length) return { errors, warnings: [] };
  const latest = addDays(today, MAX_QUARANTINE_DAYS);
  const warnings: string[] = [];
  for (const entry of value as QuarantineEntry[]) {
    const label = `${entry.file}${entry.test ? ` > ${entry.test}` : ""} (#${entry.issue})`;
    if (entry.expires > latest)
      errors.push(
        `${label} expires ${entry.expires}, more than ${MAX_QUARANTINE_DAYS} days ahead (latest ${latest}).`,
      );
    else if (entry.expires < today)
      warnings.push(`${label} expired on ${entry.expires} and no longer gets extra retries.`);
  }
  return { errors, warnings };
}

/**
 * Valid, unexpired entries. Runtime never fails on a bad file: the static check
 * rejects it, and tests keep the default retry meanwhile.
 */
export function activeQuarantine(value: unknown, today: string): QuarantineEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is QuarantineEntry =>
      quarantineSchemaErrors([entry]).length === 0 && (entry as QuarantineEntry).expires >= today,
  );
}

const posixPath = (path: string) =>
  path.replaceAll("\\", "/").replace(/^([a-z]):/i, (drive) => drive.toUpperCase());

/** `filepath` below `root` as a repository-relative POSIX path; other paths unchanged. */
export function repoRelative(filepath: string, root: string): string {
  const path = posixPath(filepath);
  const base = posixPath(root).replace(/\/+$/, "");
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
}

/**
 * `file` is repository-relative and must equal the entry's path exactly, so a file
 * elsewhere with the same tail is not exempt; `fullName` is `describe > test`.
 */
export function isQuarantined(
  entries: readonly QuarantineEntry[],
  file: string,
  fullName: string,
): boolean {
  const path = posixPath(file);
  return entries.some(
    (entry) => path === entry.file && (entry.test === null || entry.test === fullName),
  );
}
