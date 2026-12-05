// Maps repository paths to the workspace packages they affect. Dependency-free (no install
// needed), so CI can run it from a sparse checkout of manifests and tsconfigs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

export interface Workspace {
  name: string;
  /** Repository-relative directory, POSIX separators, no trailing slash. */
  dir: string;
  /** Workspace packages this one depends on, by name. */
  deps: readonly string[];
  /**
   * Paths outside `dir` that this workspace's tsconfig files include: files, directories or
   * globs (`*`, `**`, `?`), from `include` and `files`.
   */
  includes: readonly string[];
}

export interface WorkspaceGraph {
  workspaces: readonly Workspace[];
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/** Parses JSON with comments and trailing commas, as tsconfig files allow. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else {
      out += char;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function expandWorkspacePatterns(root: string, patterns: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      if (!existsSync(join(root, parent))) continue;
      for (const entry of readdirSync(join(root, parent), { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.isDirectory() && existsSync(join(root, parent, entry.name, "package.json"))) {
          dirs.push(`${parent}/${entry.name}`);
        }
      }
    } else if (existsSync(join(root, pattern, "package.json"))) {
      dirs.push(pattern);
    }
  }
  return dirs;
}

function tsconfigIncludesOutside(root: string, dir: string): string[] {
  let files: string[];
  try {
    files = readdirSync(join(root, dir)).filter((file) => /^tsconfig.*\.json$/.test(file));
  } catch {
    return [];
  }
  const includes = new Set<string>();
  for (const file of files) {
    let config: { include?: unknown; files?: unknown };
    try {
      config = parseJsonc(readFileSync(join(root, dir, file), "utf8")) as typeof config;
    } catch {
      continue;
    }
    // `extends` is not followed: no tsconfig here inherits an include from outside its package.
    const entries = [
      ...(Array.isArray(config.include) ? config.include : []),
      ...(Array.isArray(config.files) ? config.files : []),
    ];
    for (const entry of entries) {
      if (typeof entry !== "string" || !entry.startsWith("../")) continue;
      const resolved = posix.normalize(posix.join(dir, entry)).replace(/\/\*\*(\/\*)?$/, "");
      if (!resolved.startsWith("../") && !resolved.startsWith(`${dir}/`)) includes.add(resolved);
    }
  }
  return [...includes].sort();
}

/** Reads every workspace from the root package.json `workspaces` patterns. */
export function readWorkspaceGraph(root: string): WorkspaceGraph {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    workspaces?: string[] | { packages?: string[] };
  };
  const patterns = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : (manifest.workspaces?.packages ?? []);
  const dirs = expandWorkspacePatterns(root, patterns);
  const packages = dirs.map((dir) => ({
    dir,
    json: JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >,
  }));
  const names = new Set(packages.map((pkg) => String(pkg.json.name)));
  return {
    workspaces: packages.map(({ dir, json }) => {
      const deps = new Set<string>();
      for (const field of DEPENDENCY_FIELDS) {
        const value = json[field];
        if (value && typeof value === "object") {
          for (const dep of Object.keys(value)) if (names.has(dep)) deps.add(dep);
        }
      }
      deps.delete(String(json.name));
      return {
        name: String(json.name),
        dir,
        deps: [...deps].sort(),
        includes: tsconfigIncludesOutside(root, dir),
      };
    }),
  };
}

const within = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

function globRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A glob that names a directory also includes everything under it, as in tsconfig.
  return new RegExp(`^${source}(?:/.*)?$`);
}

/** Whether a tsconfig include (file, directory or glob) covers `path`. */
export function includeMatches(include: string, path: string): boolean {
  return /[*?]/.test(include) ? globRegExp(include).test(path) : within(path, include);
}

/** The workspace that owns `path`, or undefined for a root-level path. */
export function owningWorkspace(graph: WorkspaceGraph, path: string): Workspace | undefined {
  let best: Workspace | undefined;
  for (const workspace of graph.workspaces) {
    if (within(path, workspace.dir) && (!best || workspace.dir.length > best.dir.length)) {
      best = workspace;
    }
  }
  return best;
}

/** Workspaces whose sources contain `path`: the owner plus any whose tsconfig includes it. */
export function workspacesForPath(graph: WorkspaceGraph, path: string): string[] {
  const result = new Set<string>();
  const owner = owningWorkspace(graph, path);
  if (owner) result.add(owner.name);
  for (const workspace of graph.workspaces) {
    if (workspace.includes.some((include) => includeMatches(include, path)))
      result.add(workspace.name);
  }
  return [...result].sort();
}

/** `names` plus every workspace that depends on one of them, transitively. */
export function withDependents(graph: WorkspaceGraph, names: Iterable<string>): string[] {
  const result = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const workspace of graph.workspaces) {
      if (!result.has(workspace.name) && workspace.deps.some((dep) => result.has(dep))) {
        result.add(workspace.name);
        grew = true;
      }
    }
  }
  return [...result].sort();
}
