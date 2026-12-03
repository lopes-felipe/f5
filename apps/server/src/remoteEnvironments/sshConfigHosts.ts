import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isSshHost } from "@t3tools/shared/ssh/command";

const MAX_FILES = 64;
const MAX_DEPTH = 8;
const MAX_HOSTS = 200;
const MAX_FILE_BYTES = 1024 * 1024;

/** Split a config line into words, honoring double quotes as OpenSSH does. */
function words(line: string): string[] {
  const result: string[] = [];
  for (const match of line.matchAll(/"([^"]*)"|(\S+)/gu)) result.push(match[1] ?? match[2]!);
  return result;
}

/** Drop a `#` comment that starts a line or follows whitespace, outside double quotes. */
function stripComment(line: string): string {
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === "#" && !quoted && (index === 0 || /\s/u.test(line[index - 1]!)))
      return line.slice(0, index);
  }
  return line;
}

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`, "u");
}

/** Expand one Include argument; wildcards are honored in the last path segment only. */
async function expandInclude(argument: string, home: string): Promise<string[]> {
  const expanded = argument.startsWith("~/") ? path.join(home, argument.slice(2)) : argument;
  const absolute = path.isAbsolute(expanded) ? expanded : path.join(home, ".ssh", expanded);
  const directory = path.dirname(absolute);
  const name = path.basename(absolute);
  if (!/[*?]/u.test(name)) return [absolute];
  if (/[*?]/u.test(directory)) return [];
  const matcher = patternToRegExp(name);
  const entries = await fs.readdir(directory).catch(() => [] as string[]);
  return entries
    .filter((entry) => matcher.test(entry))
    .toSorted()
    .map((entry) => path.join(directory, entry));
}

/**
 * Concrete `Host` aliases from `~/.ssh/config` and the files it includes, for the Add remote
 * host field. Wildcard and negated patterns are skipped. Read-only and local only.
 */
export async function suggestSshHosts(home = os.homedir()): Promise<string[]> {
  const hosts = new Set<string>();
  const visited = new Set<string>();
  const visit = async (file: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || visited.size >= MAX_FILES || visited.has(file)) return;
    visited.add(file);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return;
    const text = await fs.readFile(file, "utf8").catch(() => "");
    for (const raw of text.split(/\r?\n/u)) {
      const line = stripComment(raw).trim();
      if (!line) continue;
      // `Keyword=value` ends the keyword at the first "=", so later ones stay in the value.
      const [keyword, ...rest] = words(line.replace(/^([^\s=]+)\s*=\s*/u, "$1 "));
      switch (keyword?.toLowerCase()) {
        case "host":
          for (const pattern of rest)
            // Patterns and aliases F5 cannot pass to ssh (spaces, a leading "-", ":") are
            // not offered, since connecting with them always fails.
            if (isSshHost(pattern) && hosts.size < MAX_HOSTS) hosts.add(pattern);
          break;
        case "include":
          for (const argument of rest)
            for (const included of await expandInclude(argument, home))
              await visit(included, depth + 1);
          break;
      }
    }
  };
  await visit(path.join(home, ".ssh", "config"), 0);
  return [...hosts].toSorted((left, right) => left.localeCompare(right));
}
