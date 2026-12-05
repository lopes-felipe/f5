import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkBuildInclusion,
  makeBuildInfoTool,
  pullRequestNumber,
  readOnlyGitRunner,
  resolveBuildInfo,
  type GitRunner,
} from "./buildInfo.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "f5-build-info-"));
  roots.push(root);
  return root;
}

/** Answers git calls from a table keyed by the joined arguments; records every call. */
function fakeGit(answers: Record<string, { code: number | null; stdout?: string }>) {
  const calls: string[][] = [];
  const runGit: GitRunner = async (_cwd, args) => {
    calls.push([...args]);
    const answer = answers[args.join(" ")] ?? answers[args[0]!] ?? { code: 128 };
    return { code: answer.code, stdout: answer.stdout ?? "" };
  };
  return { calls, runGit };
}

describe("resolveBuildInfo", () => {
  it("reads the commit a packaged build embeds", async () => {
    const root = await tempRoot();
    const dist = join(root, "apps/server/dist");
    await mkdir(dist, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ t3codeCommitHash: "ABCDEF1234567890" }),
    );
    const git = fakeGit({});
    const info = await resolveBuildInfo({
      startDir: dist,
      env: {},
      version: "0.1.16-beta.2",
      runGit: git.runGit,
    });
    expect(info).toEqual({
      version: "0.1.16-beta.2",
      prerelease: true,
      commitSha: "abcdef123456",
      isDev: false,
    });
    expect(git.calls).toEqual([]);
  });

  it("prefers the commit from the environment", async () => {
    const root = await tempRoot();
    const info = await resolveBuildInfo({
      startDir: root,
      env: { T3CODE_COMMIT_HASH: "1234567abc" },
      version: "0.1.15",
      runGit: fakeGit({}).runGit,
    });
    expect(info).toMatchObject({ commitSha: "1234567abc", prerelease: false, isDev: false });
  });

  it("reports the artifact's own version from the manifest that embeds the commit", async () => {
    const root = await tempRoot();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ version: "0.1.16-beta.3", t3codeCommitHash: "abcdef1234567" }),
    );
    const info = await resolveBuildInfo({
      startDir: root,
      env: {},
      version: "0.1.15",
      runGit: fakeGit({}).runGit,
    });
    expect(info).toMatchObject({ version: "0.1.16-beta.3", prerelease: true });
  });

  it("never treats an unrelated repository or the standalone CLI as a dev checkout", async () => {
    const root = await tempRoot();
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "dotfiles" }));
    const git = fakeGit({ "rev-parse --short=12 HEAD": { code: 0, stdout: "0123456789ab\n" } });
    const unrelated = await resolveBuildInfo({ startDir: root, env: {}, runGit: git.runGit });
    expect(unrelated).toMatchObject({ commitSha: null, isDev: false });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@t3tools/monorepo" }));
    const standalone = await resolveBuildInfo({
      startDir: root,
      env: { F5_STANDALONE_DIR: root },
      runGit: git.runGit,
    });
    expect(standalone).toMatchObject({ commitSha: null, isDev: false });
    expect(git.calls).toEqual([]);
  });

  it("uses the source checkout's HEAD for a dev server", async () => {
    const root = await tempRoot();
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@t3tools/monorepo" }));
    const src = join(root, "apps/server/src");
    await mkdir(src, { recursive: true });
    const git = fakeGit({ "rev-parse --short=12 HEAD": { code: 0, stdout: "0123456789ab\n" } });
    const info = await resolveBuildInfo({
      startDir: src,
      env: {},
      version: "0.1.15",
      runGit: git.runGit,
    });
    expect(info).toEqual({
      version: "0.1.15",
      prerelease: false,
      commitSha: "0123456789ab",
      isDev: true,
      sourceRoot: root,
    });
  });
});

describe("pullRequestNumber", () => {
  it.each([
    ["846", 846],
    ["#846", 846],
    ["https://github.com/o/r/pull/846", 846],
    ["https://gitlab.com/o/r/-/merge_requests/12/", 12],
    ["github.com:o/r#846", null],
    ["0", null],
    ["abc", null],
  ])("%s → %s", (value, expected) => {
    expect(pullRequestNumber(value)).toBe(expected);
  });
});

describe("checkBuildInclusion", () => {
  const known = { "cat-file": { code: 0 } };

  it("needs the build commit locally", async () => {
    const git = fakeGit({ "cat-file": { code: 128 } });
    const result = await checkBuildInclusion({
      cwd: "/repo",
      buildSha: "abc1234",
      target: { commit: "def5678" },
      runGit: git.runGit,
    });
    expect(result.includes).toBeNull();
  });

  it("maps merge-base exit codes for a commit", async () => {
    for (const [code, includes] of [
      [0, true],
      [1, false],
      [128, null],
    ] as const) {
      const git = fakeGit({ ...known, "merge-base": { code } });
      const result = await checkBuildInclusion({
        cwd: "/repo",
        buildSha: "abc1234",
        target: { commit: "def5678" },
        runGit: git.runGit,
      });
      expect(result.includes).toBe(includes);
      expect(git.calls[1]).toEqual(["merge-base", "--is-ancestor", "def5678", "abc1234"]);
    }
  });

  it("refuses option-like commits", async () => {
    const git = fakeGit(known);
    const result = await checkBuildInclusion({
      cwd: "/repo",
      buildSha: "abc1234",
      target: { commit: "--output=/tmp/x" },
      runGit: git.runGit,
    });
    expect(result.includes).toBeNull();
    expect(git.calls).toHaveLength(1);
  });

  it("finds a PR by the squash or merge commit that names it", async () => {
    const found = fakeGit({ ...known, log: { code: 0, stdout: "1a2b3c4\tAdd things (#846)\n" } });
    expect(
      await checkBuildInclusion({
        cwd: "/repo",
        buildSha: "abc1234",
        target: { pr: 846 },
        runGit: found.runGit,
      }),
    ).toEqual({ includes: true, via: "1a2b3c4 Add things (#846)" });
    const log = found.calls.find((call) => call[0] === "log")!;
    expect(log).toContain("--grep=(\\(#846\\)$)|(^Merge pull request #846 )");
    expect(log).toContain("--no-show-signature");

    const missing = fakeGit({ ...known, log: { code: 0, stdout: "" } });
    const result = await checkBuildInclusion({
      cwd: "/repo",
      buildSha: "abc1234",
      target: { pr: 846 },
      runGit: missing.runGit,
    });
    expect(result.includes).toBe(false);
  });

  it("does not count a PR named only in a commit body", async () => {
    // --grep matched the body of #703's squash commit, which lists (#706).
    const git = fakeGit({ ...known, log: { code: 0, stdout: "9f8e7d6\tStack parent (#703)\n" } });
    const result = await checkBuildInclusion({
      cwd: "/repo",
      buildSha: "abc1234",
      target: { pr: 706 },
      runGit: git.runGit,
    });
    expect(result.includes).toBe(false);
  });

  it("answers unknown, never no, when the history can't be read or is shallow", async () => {
    const check = (answers: Record<string, { code: number | null; stdout?: string }>) =>
      checkBuildInclusion({
        cwd: "/repo",
        buildSha: "abc1234",
        target: { pr: 846 },
        runGit: fakeGit({ ...known, ...answers }).runGit,
      });
    expect((await check({ log: { code: 128 } })).includes).toBeNull();
    expect((await check({ log: { code: null } })).includes).toBeNull();
    const shallow = {
      "rev-parse --is-shallow-repository": { code: 0, stdout: "true\n" },
      log: { code: 0, stdout: "" },
    };
    expect(await check(shallow)).toMatchObject({ includes: null, reason: /shallow/ });
    const rejecting: GitRunner = async (_cwd, args) => {
      if (args[0] === "cat-file") return { code: 0, stdout: "" };
      throw new Error("spawn failed");
    };
    expect(
      (
        await checkBuildInclusion({
          cwd: "/repo",
          buildSha: "abc1234",
          target: { pr: 846 },
          runGit: rejecting,
        })
      ).includes,
    ).toBeNull();
  });

  it("checks a PR URL only in a repository whose remote matches it", async () => {
    const remotes = {
      config: {
        code: 0,
        stdout:
          "remote.origin.url git@github.com:lopes-felipe/f5.git\nremote.fork.url https://github.com/me/f5\n",
      },
      log: { code: 0, stdout: "1a2b3c4\tAdd things (#846)\n" },
    };
    const check = (repository: string) =>
      checkBuildInclusion({
        cwd: "/repo",
        buildSha: "abc1234",
        target: { pr: 846, repository },
        runGit: fakeGit({ ...known, ...remotes }).runGit,
      });
    expect((await check("github.com/lopes-felipe/f5")).includes).toBe(true);
    expect((await check("github.com/me/f5")).includes).toBe(true);
    expect(await check("github.com/other/repo")).toMatchObject({
      includes: null,
      reason: /remotes point elsewhere/,
    });
  });
});

describe("readOnlyGitRunner", () => {
  it("neutralizes the repository's helpers, signatures and fetches", async () => {
    const root = await tempRoot();
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "config", "gpg.program", "/tmp/never-run-me"]);
    let seen: NodeJS.ProcessEnv = {};
    const runner = readOnlyGitRunner(
      async (_cwd, _args, env) => {
        seen = env;
        return { code: 0, stdout: "" };
      },
      { PATH: process.env.PATH },
    );
    await runner(root, ["log"]);
    const pairs = Object.fromEntries(
      Array.from({ length: Number(seen.GIT_CONFIG_COUNT) }, (_, index) => [
        seen[`GIT_CONFIG_KEY_${index}`],
        seen[`GIT_CONFIG_VALUE_${index}`],
      ]),
    );
    expect(pairs).toMatchObject({
      "gpg.program": "",
      "log.showSignature": "false",
      "protocol.allow": "never",
    });
    expect(seen).toMatchObject({ GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  });
});

describe("makeBuildInfoTool", () => {
  it("returns build facts alone, and checks a PR in the thread's repository", async () => {
    const git = fakeGit({ "cat-file": { code: 0 }, log: { code: 0, stdout: "" } });
    const tool = makeBuildInfoTool({
      startDir: await tempRoot(),
      env: { T3CODE_COMMIT_HASH: "abc1234" },
      version: "0.1.15",
      runGit: git.runGit,
    });
    expect(await tool("/repo", {})).toEqual({
      version: "0.1.15",
      prerelease: false,
      commitSha: "abc1234",
      isDev: false,
    });
    expect((await tool("/repo", { pr: "#9" })).check).toMatchObject({ includes: false });
    expect((await tool(undefined, { pr: "#9" })).check).toMatchObject({ includes: null });
    expect((await tool("/repo", { pr: "nope" })).check).toMatchObject({ includes: null });
  });
});
