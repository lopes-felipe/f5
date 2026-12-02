// Splits a `workspace` repro filter (a repository path) into the package to run in and
// the test file inside it, for `.github/workflows/ci-flake-repro.yml`:
//
//   node scripts/ci-repro-target.ts apps/desktop/src/x.test.ts   # prints "apps/desktop\nsrc/x.test.ts"
//
// It rejects targets the workspace suite must not run: the server (its suites have
// their own stages and timeouts), browser tests (they need the browser config), whole
// packages, path traversal and anything Vitest would read as a flag.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type ReproTarget = { package: string; target: string } | { error: string };

export function workspaceTarget(
  filter: string,
  packageExists: (dir: string) => boolean,
): ReproTarget {
  const parts = filter.split("/");
  const packageDir =
    parts[0] === "scripts"
      ? "scripts"
      : (parts[0] === "apps" || parts[0] === "packages") && parts[1]
        ? `${parts[0]}/${parts[1]}`
        : undefined;
  if (!packageDir)
    return { error: "A workspace filter starts with apps/<name>/, packages/<name>/ or scripts/." };
  const target = filter.slice(packageDir.length + 1);
  if (parts.some((part) => part === ".." || part === "."))
    return { error: "A workspace filter may not contain . or .. segments." };
  if (packageDir === "apps/server")
    return {
      error: "Use the server-unit, server-integration or server-git suite for apps/server.",
    };
  if (/\.browser\.tsx?$/.test(filter))
    return { error: "Use the web-browser suite for browser tests." };
  if (!target || target.startsWith("-") || target.endsWith("/"))
    return { error: "A workspace filter names a test file inside the package." };
  if (!packageExists(packageDir)) return { error: `${packageDir} is not a package.` };
  return { package: packageDir, target };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = workspaceTarget(process.argv[2] ?? "", (dir) =>
    existsSync(resolve(dir, "package.json")),
  );
  if ("error" in result) {
    console.log(`::error title=CI flake repro::${result.error}`);
    process.exitCode = 1;
  } else console.log(`${result.package}\n${result.target}`);
}
