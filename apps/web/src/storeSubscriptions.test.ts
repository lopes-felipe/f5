import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE_ROOT = import.meta.dirname;
const WHOLE_THREADS_SUBSCRIPTION = /=> \(?(s|state|store)\)?\.threads\)/;

/**
 * Reads that subscribe to the whole server config or every setting, but deliberately: each
 * hands the full object to shared helpers whose field needs aren't fixed. Keep it short and
 * say why for each entry.
 */
const WHOLE_CONFIG_ALLOWED = new Map<string, string>([
  // Composer dispatch and the timeline read providers, settings, keybindings and editors.
  ["components/ChatView.tsx", "useQuery(serverConfigQueryOptions"],
  // Model option helpers take the merged project settings object.
  ["components/scheduled/ScheduledTaskDialog.tsx", "useSettings(undefined"],
  ["components/upstream/UpstreamDialogs.tsx", "useSettings(undefined"],
]);

/** Index just past the parenthesis that closes the one at `open`. */
function closingParen(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return source.length;
}

/**
 * Whole-config reads in one file: a `useQuery` whose options spread
 * `serverConfigQueryOptions(...)` (with any argument, on any number of lines) without a
 * `select`, and `useSettings` called with no selector.
 */
function wholeConfigReads(source: string): Array<{ index: number; text: string }> {
  const reads: Array<{ index: number; text: string }> = [];
  for (const match of source.matchAll(/\buseQuery\(/g)) {
    const open = match.index + match[0].length - 1;
    const call = source.slice(match.index, closingParen(source, open));
    if (!call.includes("serverConfigQueryOptions(")) continue;
    // `notifyOnChangeProps: []` keeps the cache subscription without re-rendering.
    if (/\bselect\s*[:,}]|notifyOnChangeProps:\s*\[\]/.test(call)) continue;
    reads.push({ index: match.index, text: call });
  }
  for (const match of source.matchAll(/\buseSettings\(\s*(\)|undefined\b)/g)) {
    reads.push({ index: match.index, text: match[0] });
  }
  return reads;
}

function wholeConfigOffenders(): string[] {
  return sourceFiles(SOURCE_ROOT).flatMap((path) => {
    // Allow-list keys use "/" on every platform.
    const file = relative(SOURCE_ROOT, path).split(sep).join("/");
    const source = readFileSync(path, "utf8");
    const allowed = WHOLE_CONFIG_ALLOWED.get(file);
    return wholeConfigReads(source)
      .filter((read) => !(allowed && read.text.startsWith(allowed)))
      .map((read) => {
        const line = source.slice(0, read.index).split("\n").length;
        return `${file}:${line}: ${read.text.split("\n")[0]?.trim()}`;
      });
  });
}

function offendingLines(pattern: RegExp): string[] {
  return sourceFiles(SOURCE_ROOT).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        pattern.test(line) ? [`${relative(SOURCE_ROOT, path)}:${index + 1}: ${line.trim()}`] : [],
      ),
  );
}

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.(test|browser)\.(ts|tsx)$/.test(entry)) continue;
    files.push(path);
  }
  return files;
}

describe("store subscriptions", () => {
  // Every streaming delta replaces `state.threads`, so subscribing to the
  // whole array re-renders the subscriber for each token. Use the selectors
  // in `threadSelectors.ts` (summaries, ordered ids, `useThread`) instead.
  it("never subscribes to the whole threads array", () => {
    const offenders = offendingLines(WHOLE_THREADS_SUBSCRIPTION);
    expect(offenders).toEqual([]);
  });

  // Provider status pushes, keybinding edits and every settings write replace the server
  // config entry, so a component that reads all of it re-renders for each of them. Pass a
  // `select` (see the selectors in `lib/serverReactQuery.ts`) or a `useSettings` selector.
  it("never reads the whole server config or all settings", () => {
    expect(wholeConfigOffenders()).toEqual([]);
  });

  it("recognizes multi-line, argument and project-scoped whole-config reads", () => {
    const source = [
      "useQuery({",
      "  ...serverConfigQueryOptions(environmentId),",
      "  enabled: false,",
      "});",
      "useQuery(serverConfigQueryOptions(id));",
      "useQuery({ ...serverConfigQueryOptions(), select: selectServerProviders });",
      "useSettings(undefined, projectId);",
      "useSettings();",
      "useSettings(selectTheme);",
    ].join("\n");
    expect(wholeConfigReads(source).map((read) => read.text.split("\n")[0])).toEqual([
      "useQuery({",
      "useQuery(serverConfigQueryOptions(id))",
      "useSettings(undefined",
      "useSettings()",
    ]);
  });
});
