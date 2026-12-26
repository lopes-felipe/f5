import { PersistenceSqlError } from "../../persistence/Errors";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import type { ProjectionProject } from "../../persistence/Services/ProjectionProjects";
import type { TextGenerationShape } from "../Services/TextGeneration";
import { makeGitProjectRepositories } from "../testDoubles";
import { emptyGitProjectRepositories } from "../testDoubles";
import { realpathSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deferred, Effect, Layer, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";

import { ForgeAccounts, type ForgeAccountsShape } from "../../sourceControl/accountRouting.ts";
import { makeGitManager } from "./GitManager.ts";
import { GitWorkspaceSwitch } from "../workspaceSwitch.ts";
import { GitPlaceholderRename } from "../placeholderRename.ts";
import type { WorktreePreparationReceipt } from "../../persistence/Services/WorktreePreparations.ts";
import { GitCommandError, GitHubCliError } from "../Errors.ts";
import { GitCore, type GitCoreShape, type GitStatusDetails } from "../Services/GitCore.ts";
import { GitHubCli } from "../Services/GitHubCli.ts";
import { TextGeneration } from "../Services/TextGeneration.ts";
import {
  makeFakeGitCore,
  makeFakeGitHubCli,
  makeFakeTextGeneration,
  type FakeGitHubCliOptions,
} from "../testDoubles.ts";
import { ServerConfig, type ServerConfigShape } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";

const cwd = process.cwd();

const cleanStatus: GitStatusDetails = {
  branch: "feature/test",
  upstreamRef: "origin/feature/test",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
};

const dirtyStatus: GitStatusDetails = {
  ...cleanStatus,
  hasWorkingTreeChanges: true,
  workingTree: {
    files: [{ path: "src/change.ts", insertions: 4, deletions: 1 }],
    insertions: 4,
    deletions: 1,
  },
};

function makeServerConfig(): ServerConfigShape {
  const baseDir = path.join(process.env.TMPDIR ?? "/tmp", "f5-git-manager-unit");
  const stateDir = path.join(baseDir, "state");
  const logsDir = path.join(stateDir, "logs");
  return {
    mode: "web",
    port: 0,
    host: undefined,
    cwd,
    baseDir,
    stateDir,
    dbPath: path.join(stateDir, "state.sqlite"),
    keybindingsConfigPath: path.join(stateDir, "keybindings.json"),
    worktreesDir: path.join(baseDir, "worktrees"),
    attachmentsDir: path.join(stateDir, "attachments"),
    logsDir,
    serverLogPath: path.join(logsDir, "server.log"),
    providerLogsDir: path.join(logsDir, "provider"),
    providerEventLogPath: path.join(logsDir, "provider", "events.log"),
    terminalLogsDir: path.join(logsDir, "terminals"),
    staticDir: undefined,
    devUrl: undefined,
    noBrowser: true,
    authToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    observabilityEnabled: false,
    acpHardeningEnabled: false,
  };
}

async function makeManager(options?: {
  readonly gitCore?: Partial<GitCoreShape>;
  readonly settings?: Partial<ServerSettings>;
  readonly projectLookup?: Parameters<typeof makeGitProjectRepositories>[1];
  readonly projects?: readonly ProjectionProject[];
  readonly textGeneration?: Partial<TextGenerationShape>;
  readonly gitHub?: FakeGitHubCliOptions;
  readonly listOpenPullRequests?: ReturnType<
    typeof makeFakeGitHubCli
  >["service"]["listOpenPullRequests"];
  readonly forgeAccounts?: ForgeAccountsShape;
}) {
  const git = makeFakeGitCore(options?.gitCore);
  const github = makeFakeGitHubCli(options?.gitHub);
  const layer = Layer.mergeAll(
    Layer.succeed(GitCore, git.service),
    Layer.succeed(
      GitHubCli,
      options?.listOpenPullRequests
        ? { ...github.service, listOpenPullRequests: options.listOpenPullRequests }
        : github.service,
    ),
    Layer.succeed(TextGeneration, makeFakeTextGeneration(options?.textGeneration)),
    Layer.succeed(ServerConfig, makeServerConfig()),
    ServerSettingsService.layerTest(options?.settings),
    makeGitProjectRepositories(options?.projects, options?.projectLookup),
    NodeServices.layer,
  );
  const run = makeGitManager.pipe(Effect.provide(layer));
  const manager = await Effect.runPromise(
    options?.forgeAccounts
      ? run.pipe(Effect.provideService(ForgeAccounts, options.forgeAccounts))
      : run,
  );
  return { manager, git, github };
}

describe("GitManager unit", () => {
  it("finishes status while optional progress delivery is stalled", async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Deferred.makeUnsafe<void>();
    const { manager } = await makeManager({
      gitCore: { statusDetails: () => Effect.succeed(cleanStatus) },
      listOpenPullRequests: () => Effect.succeed([]),
    });
    const status = Effect.runPromise(
      manager.status({ cwd }, () =>
        Effect.sync(() => waiting.resolve()).pipe(Effect.andThen(Deferred.await(release))),
      ),
    );
    await waiting.promise;
    try {
      expect((await status).branch).toBe(cleanStatus.branch);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
    }
  });
  it("replays one interim to joiners even when the initiating caller aborts", async () => {
    const forge = Deferred.makeUnsafe<void>();
    const scanned = vi.fn(() => Effect.succeed(cleanStatus));
    const { manager } = await makeManager({
      gitCore: { statusDetails: scanned },
      listOpenPullRequests: () => Deferred.await(forge).pipe(Effect.as([])),
    });
    const firstInterim = Promise.withResolvers<void>();
    const secondInterim = Promise.withResolvers<void>();
    const abort = new AbortController();
    const first = Effect.runPromise(
      manager.status({ cwd }, (local) =>
        Effect.sync(() => {
          expect(local.pr).toBeNull();
          firstInterim.resolve();
        }),
      ),
      { signal: abort.signal },
    );
    const canceled = expect(first).rejects.toThrow();
    await firstInterim.promise;
    const joined = Effect.runPromise(
      manager.status({ cwd, includeRemote: true }, () =>
        Effect.sync(() => secondInterim.resolve()),
      ),
    );
    await secondInterim.promise;
    abort.abort();
    await canceled;
    expect(scanned).toHaveBeenCalledTimes(1);
    await Effect.runPromise(Deferred.succeed(forge, undefined));
    expect((await joined).branch).toBe(cleanStatus.branch);
    await Effect.runPromise(manager.status({ cwd }));
    expect(scanned).toHaveBeenCalledTimes(2);
  });

  it("uses a new status run after invalidation while an older scan is in flight", async () => {
    const release = Deferred.makeUnsafe<void>();
    const firstScan = Promise.withResolvers<void>();
    let runs = 0;
    const { manager } = await makeManager({
      gitCore: {
        statusDetails: () =>
          ++runs === 1
            ? Effect.sync(() => firstScan.resolve()).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(cleanStatus),
              )
            : Effect.succeed(dirtyStatus),
      },
    });
    const oldRun = Effect.runPromise(manager.status({ cwd, includePullRequest: false }));
    await firstScan.promise;
    await Effect.runPromise(manager.invalidateStatus(cwd + "/subfolder/"));
    const fresh = await Effect.runPromise(manager.status({ cwd, includePullRequest: false }));
    expect(fresh.hasWorkingTreeChanges).toBe(true);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    expect((await oldRun).hasWorkingTreeChanges).toBe(false);
    expect(runs).toBe(2);
  });
  it("tells invalidation listeners about every status invalidation until they unsubscribe", async () => {
    const { manager } = await makeManager({});
    const seen: Array<string | null> = [];
    const unsubscribe = manager.onStatusInvalidated!((value) => {
      seen.push(value);
    });
    const failing = manager.onStatusInvalidated!(() => {
      throw new Error("listener failure");
    });
    // Registered after the failing listener, so it proves later listeners still run.
    const after: Array<string | null> = [];
    const unsubscribeAfter = manager.onStatusInvalidated!((value) => {
      after.push(value);
    });
    await Effect.runPromise(manager.invalidateStatus(cwd));
    await Effect.runPromise(manager.invalidateStatus());
    unsubscribe();
    failing();
    unsubscribeAfter();
    await Effect.runPromise(manager.invalidateStatus(cwd));
    // Listeners receive the resolved path.
    const resolved = realpathSync(cwd);
    expect(seen).toEqual([resolved, null]);
    expect(after).toEqual([resolved, null]);
  });
  it("fails before Git mutations when project settings cannot be resolved", async () => {
    const { manager, git } = await makeManager({
      projectLookup: () =>
        Effect.fail(new PersistenceSqlError({ operation: "listAll", detail: "unavailable" })),
    });
    await expect(
      Effect.runPromise(manager.runStackedAction({ cwd, action: "commit", featureBranch: true })),
    ).rejects.toThrow("unavailable");
    expect(Object.values(git.calls).flat()).toEqual([]);
  });
  it("uses the project's writing preferences and text generation account", async () => {
    const projectId = ProjectId.makeUnsafe("git-project");
    const selected = { instanceId: ProviderInstanceId.makeUnsafe("codex"), model: "project-model" };
    let captured: Parameters<TextGenerationShape["generateCommitMessage"]>[0] | undefined;
    const { manager } = await makeManager({
      projects: [
        {
          projectId,
          title: "Git project",
          workspaceRoot: cwd,
          defaultModel: null,
          scripts: [],
          createdAt: "2026-09-29T00:00:00Z",
          updatedAt: "2026-09-29T00:00:00Z",
          deletedAt: null,
        },
      ],
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            textGenerationModelSelection: selected,
            sourceControlWriting: {
              ...DEFAULT_SERVER_SETTINGS.sourceControlWriting,
              customInstructions: "Project instructions",
            },
          },
        },
      },
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "1 file changed", stagedPatch: "+change" }),
      },
      textGeneration: {
        generateCommitMessage: (input) => {
          captured = input;
          return Effect.succeed({ subject: "Scoped commit", body: "" });
        },
      },
    });
    await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit" }));
    expect(captured?.modelSelection).toEqual(selected);
    expect(captured?.writingPreferences?.customInstructions).toBe("Project instructions");
  });

  it("returns missing worktree status without running git", async () => {
    const { manager, git, github } = await makeManager();
    const status = await Effect.runPromise(
      manager.status({ cwd: path.join(cwd, `missing-${crypto.randomUUID()}`) }),
    );
    expect(status.worktreeMissing).toBe(true);
    expect(Object.values(git.calls).flat()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it.each([true, false])(
    "keeps branch PR metadata with includeRemote=%s",
    async (includeRemote) => {
      const { manager, git } = await makeManager({
        gitCore: { statusDetails: () => Effect.succeed(cleanStatus) },
        gitHub: {
          pullRequests: [
            {
              number: 42,
              title: "Fast tests",
              url: "https://github.com/t3tools/f5/pull/42",
              baseRefName: "main",
              headRefName: "feature/test",
              headRefOid: "abc123",
              state: "open",
            },
          ],
        },
      });

      const status = await Effect.runPromise(manager.status({ cwd, includeRemote }));
      expect(git.calls.statusDetails).toHaveLength(1);
      expect(git.calls.inspectCheckoutIdentity).toHaveLength(1);

      expect(status.pr).toEqual({
        number: 42,
        title: "Fast tests",
        url: "https://github.com/t3tools/f5/pull/42",
        baseBranch: "main",
        headBranch: "feature/test",
        headOid: "abc123",
        state: "open",
      });
      expect(status.changeRequest).toMatchObject({
        id: "42",
        provider: { kind: "github", remoteName: "origin" },
      });
    },
  );
  it("skips forge lookups only for an explicit interim scan", async () => {
    const { manager, github, git } = await makeManager({
      gitCore: { statusDetails: () => Effect.succeed(cleanStatus) },
    });
    const result = await Effect.runPromise(
      manager.status({ cwd, includeRemote: false, includePullRequest: false }),
    );
    expect(result.branch).toBe(cleanStatus.branch);
    expect(result.pr).toBeNull();
    expect(github.calls).toEqual([]);
    expect(git.calls.statusDetails).toHaveLength(1);
    expect(git.calls.inspectCheckoutIdentity).toHaveLength(0);
  });
  it("does not query the forge for a branch that only tracks a local branch", async () => {
    const { manager, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed({ ...cleanStatus, upstreamRef: "test" }),
        readConfigValue: (_cwd, key) =>
          Effect.succeed(key === "branch.feature/test.remote" ? "." : null),
        resolveCommit: (_cwd, ref) =>
          Effect.succeed(ref === "refs/heads/feature/test" ? "local-head" : null),
      },
    });
    const status = await Effect.runPromise(manager.status({ cwd }));
    expect(status.pr).toBeNull();
    expect(status.changeRequest).toBeNull();
    expect(github.calls).toEqual([]);
  });
  it("finds a locally tracking branch's own PR when the branch was published separately", async () => {
    const { manager } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed({ ...cleanStatus, upstreamRef: "test" }),
        readConfigValue: (_cwd, key) =>
          Effect.succeed(key === "branch.feature/test.remote" ? "." : null),
        resolveCommit: (_cwd, ref) =>
          Effect.succeed(
            ["refs/heads/feature/test", "refs/remotes/origin/feature/test"].includes(ref)
              ? "local-head"
              : null,
          ),
      },
      gitHub: {
        pullRequests: [
          {
            number: 1,
            title: "Tracked branch",
            url: "https://github.com/t3tools/f5/pull/1",
            baseRefName: "main",
            headRefName: "test",
          },
          {
            number: 2,
            title: "Published feature",
            url: "https://github.com/t3tools/f5/pull/2",
            baseRefName: "main",
            headRefName: "feature/test",
          },
        ],
      },
    });
    expect((await Effect.runPromise(manager.status({ cwd }))).pr?.number).toBe(2);
  });
  it("rejects remote metadata when the checked-out branch changes during the lookup", async () => {
    let reads = 0;
    const { manager } = await makeManager({
      gitCore: {
        statusDetails: () =>
          Effect.succeed({
            ...cleanStatus,
            branch: reads++ === 0 ? cleanStatus.branch : "next-branch",
          }),
        inspectCheckoutIdentity: () =>
          Effect.succeed({ canonicalRoot: cwd, commonDir: cwd, branch: "next-branch" }),
      },
      gitHub: {
        pullRequests: [
          {
            number: 42,
            title: "Old branch",
            url: "https://github.com/t3tools/f5/pull/42",
            baseRefName: "main",
            headRefName: cleanStatus.branch!,
            headRefOid: "abc",
            state: "open",
          },
        ],
      },
    });
    const result = await Effect.runPromise(manager.status({ cwd }));
    expect(result.branch).toBe("next-branch");
    expect(result.pr).toBeNull();
  });

  it("announces a pull request once when status sees it change state", async () => {
    const pr = {
      number: 42,
      title: "Fast tests",
      url: "https://github.com/t3tools/f5/pull/42",
      baseRefName: "main",
      headRefName: "feature/test",
      headRefOid: "abc123",
      state: "open" as "open" | "merged",
    };
    const { manager } = await makeManager({
      gitCore: { statusDetails: () => Effect.succeed(cleanStatus) },
      gitHub: {
        get pullRequests() {
          return [{ ...pr }];
        },
      },
    });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const changes: string[] = [];
          yield* Stream.runForEach(manager.pullRequestStateChanges!, (url) =>
            Effect.sync(() => changes.push(url)),
          ).pipe(Effect.forkScoped);
          yield* Effect.sleep("10 millis");
          yield* manager.status({ cwd });
          pr.state = "merged";
          yield* manager.status({ cwd });
          yield* manager.status({ cwd });
          yield* Effect.sleep("10 millis");
          return changes;
        }),
      ),
    );
    // An open first read is not news; the merge is, once.
    expect([...seen]).toEqual(["https://github.com/t3tools/f5/pull/42"]);
  });

  it("fails closed instead of dispatching GitHub operations for unsupported remotes", async () => {
    const { manager, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        listRemotes: () =>
          Effect.succeed([{ name: "origin", url: "git@gitlab.com:octo/repo.git" }]),
      },
    });

    const status = await Effect.runPromise(manager.status({ cwd }));
    expect(status.pr).toBeNull();
    expect(status.changeRequest).toBeNull();
    expect(github.calls).toEqual([]);

    await expect(
      Effect.runPromise(manager.resolvePullRequest({ cwd, reference: "7" })),
    ).rejects.toThrow("Configure a forge account");
    expect(github.calls).toEqual([]);
  });

  it("keeps status usable when pull-request lookup fails", async () => {
    const github = makeFakeGitHubCli();
    const failingGithub = {
      ...github.service,
      execute: () =>
        Effect.fail(
          new GitHubCliError({ operation: "execute", detail: "gh unavailable", kind: "generic" }),
        ),
    };
    const git = makeFakeGitCore({ statusDetails: () => Effect.succeed(cleanStatus) });
    const layer = Layer.mergeAll(
      Layer.succeed(GitCore, git.service),
      Layer.succeed(GitHubCli, failingGithub),
      Layer.succeed(TextGeneration, makeFakeTextGeneration()),
      Layer.succeed(ServerConfig, makeServerConfig()),
      ServerSettingsService.layerTest(),
      emptyGitProjectRepositories,
      NodeServices.layer,
    );
    const manager = await Effect.runPromise(makeGitManager.pipe(Effect.provide(layer)));

    const status = await Effect.runPromise(manager.status({ cwd }));

    expect(status.pr).toBeNull();
    expect(status.branch).toBe("feature/test");
  });

  it("keeps the last known PR through a deferred lookup and clears it on a found-none read", async () => {
    const github = makeFakeGitHubCli();
    const pr = {
      number: 42,
      title: "Fast tests",
      url: "https://github.com/t3tools/f5/pull/42",
      baseRefName: "main",
      headRefName: "feature/test",
      state: "open" as const,
    };
    let mode: "found" | "rate-limited" | "none" = "found";
    const flakyGithub = {
      ...github.service,
      listOpenPullRequests: () =>
        mode === "rate-limited"
          ? Effect.fail(
              new GitHubCliError({
                operation: "schedule",
                kind: "rate_limited",
                detail: "GitHub requests are waiting for the retry window.",
              }),
            )
          : Effect.succeed(mode === "found" ? [pr] : []),
    };
    const git = makeFakeGitCore({ statusDetails: () => Effect.succeed(cleanStatus) });
    const layer = Layer.mergeAll(
      Layer.succeed(GitCore, git.service),
      Layer.succeed(GitHubCli, flakyGithub),
      Layer.succeed(TextGeneration, makeFakeTextGeneration()),
      Layer.succeed(ServerConfig, makeServerConfig()),
      ServerSettingsService.layerTest(),
      emptyGitProjectRepositories,
      NodeServices.layer,
    );
    const manager = await Effect.runPromise(makeGitManager.pipe(Effect.provide(layer)));

    expect((await Effect.runPromise(manager.status({ cwd }))).pr?.number).toBe(42);
    mode = "rate-limited";
    expect((await Effect.runPromise(manager.status({ cwd }))).pr?.number).toBe(42);
    mode = "none";
    expect((await Effect.runPromise(manager.status({ cwd }))).pr).toBeNull();
    mode = "rate-limited";
    expect((await Effect.runPromise(manager.status({ cwd }))).pr).toBeNull();
  });

  it("skips commit cleanly when no staged context exists", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        prepareCommitContext: () => Effect.succeed(null),
      },
    });

    const result = await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit" }));

    expect(result.commit).toEqual({ status: "skipped_no_changes" });
    expect(git.calls.commit).toHaveLength(0);
  });

  it("generates and creates a commit through GitCore", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "1 file changed", stagedPatch: "+fast" }),
      },
    });

    const result = await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit" }));

    expect(result.commit).toEqual({
      status: "created",
      commitSha: "abc123",
      subject: "Generated commit",
    });
    expect(git.calls.commitPrepared.map((args) => args.slice(0, 3))).toEqual([
      [cwd, "Generated commit", "Generated body"],
    ]);
  });

  it("forwards selected files and preserves a custom subject/body", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "selected", stagedPatch: "+selected" }),
      },
    });

    await Effect.runPromise(
      manager.runStackedAction({
        cwd,
        action: "commit",
        filePaths: ["src/selected.ts"],
        commitMessage: "Custom subject\n\nCustom body",
      }),
    );

    expect(git.calls.prepareCommitContext).toEqual([[cwd, ["src/selected.ts"]]]);
    expect(git.calls.commitPrepared.map((args) => args.slice(0, 3))).toEqual([
      [cwd, "Custom subject", "Custom body"],
    ]);
  });

  it("retains the suggestion and stops the entire action when commit context changed", async () => {
    const { manager, git, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "selected", stagedPatch: "+selected" }),
        commitPrepared: () => Effect.succeed({ status: "context_changed" }),
      },
    });
    const result = await Effect.runPromise(
      manager.runStackedAction({
        cwd,
        action: "commit_push_pr",
        featureBranch: true,
        commitMessage: "Keep this suggestion\n\nThe full body remains available.",
      }),
    );
    expect(result.commit).toEqual({
      status: "context_changed",
      subject: "Keep this suggestion",
      suggestedMessage: "Keep this suggestion\n\nThe full body remains available.",
    });
    expect(result.branch.status).toBe("skipped_not_requested");
    expect(result.push.status).toBe("skipped_not_requested");
    expect(result.pr.status).toBe("skipped_not_requested");
    expect(git.calls.commit).toHaveLength(0);
    expect(git.calls.createBranch).toHaveLength(0);
    expect(git.calls.checkoutBranch).toHaveLength(0);
    expect(git.calls.pushCurrentBranch).toHaveLength(0);
    expect(github.calls).toHaveLength(0);
  });

  it("creates and checks out a collision-safe feature branch before committing", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
        listLocalBranchNames: () =>
          Effect.succeed(["main", "f5/feat/generated-commit", "f5/feat/generated-commit-1"]),
      },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push", featureBranch: true }),
    );

    expect(result.branch).toEqual({ status: "created", name: "f5/feat/generated-commit-2" });
    expect(git.calls.createBranch).toHaveLength(0);
    expect(git.calls.checkoutBranch).toHaveLength(0);
    expect(git.calls.commitPrepared[0]?.[4]).toEqual({ newBranch: "f5/feat/generated-commit-2" });
    expect(git.calls.pushCurrentBranch).toEqual([[cwd, "f5/feat/generated-commit-2"]]);
  });

  it.each([
    ["Fix crash in login", "f5/fix/fix-crash-in-login"],
    ["refactor: extract the session store", "f5/refactor/extract-the-session-store"],
  ])("types the feature branch for %j from the message", async (commitMessage, expected) => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(dirtyStatus),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
      },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit", featureBranch: true, commitMessage }),
    );

    expect(result.branch).toEqual({ status: "created", name: expected });
    expect(git.calls.commitPrepared[0]?.[4]).toEqual({ newBranch: expected });
  });

  it.each(["created", "context_changed"] as const)(
    "uses the workspace transition before a generated-branch commit (%s)",
    async (status) => {
      const order: string[] = [];
      const { manager, git } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed(dirtyStatus),
          prepareCommitContext: () =>
            Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
          commitPrepared: () =>
            Effect.sync(() => {
              order.push("commit");
              return status === "created" ? { status, commitSha: "a".repeat(40) } : { status };
            }),
        },
      });
      const switched: unknown[] = [];
      const result = await Effect.runPromise(
        manager.runStackedAction({ cwd, action: "commit_push", featureBranch: true }).pipe(
          Effect.provideService(GitWorkspaceSwitch, (input) =>
            Effect.sync(() => {
              order.push("switch");
              switched.push(input);
            }),
          ),
        ),
      );
      expect(order).toEqual(["switch", "commit"]);
      expect(switched).toEqual([{ cwd, branch: "f5/feat/generated-commit", create: true }]);
      expect(git.calls.commitPrepared[0]?.[4]).toBeUndefined();
      expect(git.calls.createBranch).toHaveLength(0);
      expect(result.branch).toEqual({ status: "created", name: "f5/feat/generated-commit" });
      if (status === "context_changed") expect(git.calls.pushCurrentBranch).toHaveLength(0);
    },
  );

  const placeholderReceipt = (branch: string, namingIntent = "temporary") =>
    Effect.succeed({ branch, namingIntent } as unknown as WorktreePreparationReceipt);

  it("gives an unpushed placeholder branch its final name before the first push", async () => {
    const placeholder = { ...dirtyStatus, branch: "f5/wip/foo", upstreamRef: null };
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(placeholder),
        readWorktreePreparation: () => placeholderReceipt("f5/wip/foo"),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
      },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push" }),
    );

    expect(git.calls.renameBranch).toEqual([
      [{ cwd, oldBranch: "f5/wip/foo", newBranch: "f5/feat/generated-commit" }],
    ]);
    expect(result.branch).toEqual({ status: "renamed", name: "f5/feat/generated-commit" });
    expect(git.calls.pushCurrentBranch).toEqual([[cwd, "f5/feat/generated-commit"]]);
  });

  it.each(["f5/wip/fix-login-redirect", "t3code-abcd1234"])(
    "does not publish the placeholder slug of %s when nothing was committed",
    async (branch) => {
      const { manager, git } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed({ ...cleanStatus, branch, upstreamRef: null }),
          readWorktreePreparation: () => placeholderReceipt(branch),
        },
      });

      await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit_push" }));

      expect(git.calls.renameBranch).toEqual([
        [{ cwd, oldBranch: branch, newBranch: "f5/feat/update" }],
      ]);
    },
  );

  it("renames through the transport hook and pushes what another rename left", async () => {
    const renames: unknown[] = [];
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: (() => {
          let calls = 0;
          return () =>
            Effect.succeed({
              ...dirtyStatus,
              branch: calls++ === 0 ? "f5/wip/foo" : "f5/fix/foo",
              upstreamRef: null,
            });
        })(),
        readWorktreePreparation: () => placeholderReceipt("f5/wip/foo"),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
      },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push" }).pipe(
        Effect.provideService(GitPlaceholderRename, (input) =>
          Effect.sync(() => {
            renames.push(input);
            return null;
          }),
        ),
      ),
    );

    expect(renames).toEqual([
      { cwd, oldBranch: "f5/wip/foo", newBranch: "f5/feat/generated-commit" },
    ]);
    expect(git.calls.renameBranch).toHaveLength(0);
    expect(result.branch).toEqual({ status: "renamed", name: "f5/fix/foo" });
    expect(git.calls.pushCurrentBranch).toEqual([[cwd, "f5/fix/foo"]]);
  });

  it.each([
    ["a placeholder that already has an upstream", "f5/wip/foo", "origin/f5/wip/foo", "temporary"],
    ["a named branch without an upstream", "feature/test", null, "temporary"],
    ["a look-alike under another prefix", "alice/wip/spike", null, "temporary"],
    ["a placeholder-shaped branch the user chose", "f5/wip/spike", null, "explicit"],
  ])("does not rename %s before pushing", async (_label, branch, upstreamRef, namingIntent) => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed({ ...dirtyStatus, branch, upstreamRef }),
        readWorktreePreparation: () => placeholderReceipt(branch, namingIntent),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
      },
    });

    await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit_push" }));

    expect(git.calls.renameBranch).toHaveLength(0);
    expect(git.calls.pushCurrentBranch).toEqual([[cwd, branch]]);
  });

  it("does not rename a placeholder in a checkout F5 did not prepare", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () =>
          Effect.succeed({ ...dirtyStatus, branch: "f5/wip/foo", upstreamRef: null }),
        readWorktreePreparation: () => Effect.succeed(null),
        prepareCommitContext: () =>
          Effect.succeed({ stagedSummary: "change", stagedPatch: "+change" }),
      },
    });

    await Effect.runPromise(manager.runStackedAction({ cwd, action: "commit_push" }));

    expect(git.calls.renameBranch).toHaveLength(0);
  });

  it("rejects push actions from detached HEAD before mutating Git", async () => {
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed({ ...cleanStatus, branch: null, upstreamRef: null }),
      },
    });

    await expect(
      Effect.runPromise(manager.runStackedAction({ cwd, action: "commit_push" })),
    ).rejects.toThrow("Cannot push from detached HEAD");
    expect(git.calls.prepareCommitContext).toHaveLength(0);
  });

  it("returns an existing PR without generating or creating another", async () => {
    const existing = {
      number: 17,
      title: "Existing PR",
      url: "https://github.com/t3tools/f5/pull/17",
      baseRefName: "main",
      headRefName: "feature/test",
      state: "open" as const,
    };
    const { manager, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        prepareCommitContext: () => Effect.succeed(null),
      },
      gitHub: { pullRequests: [existing] },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push_pr" }),
    );

    expect(result.pr).toMatchObject({ status: "opened_existing", number: 17 });
    expect(github.calls.some((call) => call.startsWith("createPullRequest:"))).toBe(false);
  });

  it("creates a PR and confirms it with a second lookup", async () => {
    const created = {
      number: 18,
      title: "Generated pull request",
      url: "https://github.com/t3tools/f5/pull/18",
      baseRefName: "main",
      headRefName: "feature/test",
      state: "open" as const,
    };
    const { manager, github, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        prepareCommitContext: () => Effect.succeed(null),
      },
      gitHub: { pullRequestSequence: [[], [created]] },
    });

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push_pr" }),
    );

    expect(result.pr).toMatchObject({ status: "created", number: 18, baseBranch: "main" });
    expect(github.calls).toContain("createPullRequest:main:feature/test");
    expect(git.calls.readRangeContext).toEqual([[cwd, "main"]]);
  });

  it("reports a created PR when its follow-up lookup fails", async () => {
    const { manager, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        prepareCommitContext: () => Effect.succeed(null),
      },
    });
    const lookup = vi
      .spyOn(github.service, "listOpenPullRequests")
      .mockReturnValueOnce(Effect.succeed([]))
      .mockReturnValueOnce(
        Effect.fail(
          new GitHubCliError({
            operation: "listOpenPullRequests",
            detail: "GitHub API rate limit exceeded.",
          }),
        ),
      );

    const result = await Effect.runPromise(
      manager.runStackedAction({ cwd, action: "commit_push_pr" }),
    );

    expect(github.calls).toContain("createPullRequest:main:feature/test");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(result.pr).toEqual({
      status: "created",
      baseBranch: "main",
      headBranch: "feature/test",
      title: "Generated pull request",
    });
  });

  it("fails before creating a PR when the initial lookup fails", async () => {
    const { manager, github } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        prepareCommitContext: () => Effect.succeed(null),
      },
    });
    vi.spyOn(github.service, "listOpenPullRequests").mockReturnValue(
      Effect.fail(
        new GitHubCliError({
          operation: "listOpenPullRequests",
          detail: "GitHub API rate limit exceeded.",
        }),
      ),
    );

    await expect(
      Effect.runPromise(manager.runStackedAction({ cwd, action: "commit_push_pr" })),
    ).rejects.toThrow("rate limit");
    expect(github.calls.some((call) => call.startsWith("createPullRequest:"))).toBe(false);
  });

  it("normalizes number references when resolving a pull request", async () => {
    const { manager, github } = await makeManager();

    const result = await Effect.runPromise(manager.resolvePullRequest({ cwd, reference: "#42" }));

    expect(result.pullRequest.number).toBe(42);
    expect(github.calls).toContain("getPullRequest:42");
  });

  it("prepares a local PR thread through safe Git checkout", async () => {
    const { manager, github, git } = await makeManager({
      gitCore: { statusDetails: () => Effect.succeed(cleanStatus) },
    });

    const result = await Effect.runPromise(
      manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
    );

    expect(result).toMatchObject({ branch: "feature/test", worktreePath: null });
    expect(github.calls).not.toContain("checkoutPullRequest:42");
    expect(git.calls.checkoutBranch).toHaveLength(1);
  });

  it("preserves an existing branch without tracking when the provider has no head OID", async () => {
    const { manager, git } = await makeManager({
      gitHub: {
        pullRequest: {
          number: 42,
          title: "PR",
          url: "https://github.com/t3tools/f5/pull/42",
          baseRefName: "main",
          headRefName: "feature/test",
          headRefOid: null,
        },
      },
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        listLocalBranchNames: () => Effect.succeed(["feature/test"]),
        readDefaultBranch: () => Effect.succeed("main"),
        resolveCommit: () => Effect.succeed("b".repeat(40)),
      },
    });
    const result = await Effect.runPromise(
      manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
    );
    expect(result.isOnPullRequestHead).toBe(false);
    expect(git.calls.checkoutBranch).toHaveLength(1);
    expect(git.calls.fastForwardTo).toHaveLength(0);
    expect(git.calls.setBranchUpstream).toHaveLength(0);
    expect(git.calls.fetchRemoteBranch).toHaveLength(0);
  });

  it.each(["default", "tracking", "commit"])(
    "does not fall back to fetching when PR branch safety metadata fails (%s)",
    async (failedRead) => {
      const failure = Effect.fail(
        new GitCommandError({
          operation: "read",
          cwd,
          command: "git config",
          detail: "metadata unavailable",
        }),
      );
      const { manager, git } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed(cleanStatus),
          listLocalBranchNames: () => Effect.succeed(["feature/test"]),
          resolveCommit: () => (failedRead === "commit" ? failure : Effect.succeed("b".repeat(40))),
          readDefaultBranch: () => (failedRead === "default" ? failure : Effect.succeed("main")),
          readConfigValue: (_cwd, key) =>
            key === "branch.feature/test.remote" && failedRead === "tracking"
              ? failure
              : Effect.succeed(null),
        },
        gitHub: {
          pullRequest: {
            number: 42,
            title: "PR",
            url: "https://github.com/t3tools/f5/pull/42",
            baseRefName: "main",
            headRefName: "feature/test",
            headRefOid: "a".repeat(40),
          },
        },
      });
      await expect(
        Effect.runPromise(
          manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
        ),
      ).rejects.toThrow("metadata unavailable");
      expect(git.calls.fetchPullRequestBranch).toHaveLength(0);
      expect(git.calls.fetchRemoteBranch).toHaveLength(0);
      expect(git.calls.checkoutBranch).toHaveLength(0);
      expect(git.calls.fastForwardTo).toHaveLength(0);
    },
  );

  it.each([false, true])(
    "confirms a local checkout only after a successful fast-forward (%s)",
    async (fails) => {
      const head = "a".repeat(40);
      const { manager, git } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed(cleanStatus),
          resolveCommit: () => Effect.succeed(head),
          fastForwardTo: () =>
            fails
              ? Effect.fail(
                  new GitCommandError({
                    operation: "merge",
                    cwd,
                    command: "git merge --ff-only",
                    detail: "local commits diverged",
                  }),
                )
              : Effect.void,
        },
        gitHub: {
          pullRequest: {
            number: 42,
            title: "PR",
            url: "https://github.com/t3tools/f5/pull/42",
            baseRefName: "main",
            headRefName: "feature/test",
            headRefOid: head,
          },
        },
      });
      const result = await Effect.runPromise(
        manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
      );
      expect(result.isOnPullRequestHead).toBe(!fails);
      expect(git.calls.fastForwardTo).toEqual([[cwd, head, "feature/test"]]);
    },
  );

  it.each([
    { branch: "feature/test", isCrossRepository: true, defaultBranch: "main" },
    { branch: "main", isCrossRepository: true, defaultBranch: "main" },
    { branch: "main", isCrossRepository: false, defaultBranch: "main" },
    { branch: "release", isCrossRepository: false, defaultBranch: "release" },
  ])(
    "preserves a colliding local PR branch (%j)",
    async ({ branch, isCrossRepository, defaultBranch }) => {
      const { manager, git, github } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed(cleanStatus),
          listLocalBranchNames: () => Effect.succeed([branch]),
          readDefaultBranch: () => Effect.succeed(defaultBranch),
          resolveCommit: () => Effect.succeed("b".repeat(40)),
        },
        gitHub: {
          pullRequest: {
            number: 42,
            title: "Updated PR",
            url: "https://github.com/t3tools/f5/pull/42",
            baseRefName: "main",
            headRefName: branch,
            headRefOid: "a".repeat(40),
            isCrossRepository,
            headRepositoryNameWithOwner: "contributor/f5",
            headRepositoryOwnerLogin: "contributor",
          },
        },
      });
      await expect(
        Effect.runPromise(
          manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
        ),
      ).rejects.toThrow("collides with a pull request head");
      expect(git.calls.checkoutBranch).toHaveLength(0);
      expect(git.calls.fetchRemoteBranch).toHaveLength(0);
      expect(git.calls.fastForwardTo).toHaveLength(0);
      expect(git.calls.setBranchUpstream).toHaveLength(0);
      expect(github.calls).not.toContain("checkoutPullRequest:42");
    },
  );

  it("confirms an unambiguous abbreviated provider head", async () => {
    const head = "a".repeat(40);
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        resolveCommit: () => Effect.succeed(head),
        listLocalBranchNames: () => Effect.succeed(["feature/test"]),
      },
      gitHub: {
        pullRequest: {
          number: 42,
          title: "PR",
          url: "https://github.com/t3tools/f5/pull/42",
          baseRefName: "main",
          headRefName: "feature/test",
          headRefOid: head.slice(0, 12),
        },
      },
    });
    const result = await Effect.runPromise(
      manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
    );
    expect(result.isOnPullRequestHead).toBe(true);
    expect(git.calls.fastForwardTo).toEqual([[cwd, head, "feature/test"]]);
    expect(git.calls.fetchRemoteBranch).toHaveLength(0);
    expect(git.calls.fetchPullRequestBranch).toHaveLength(0);
  });

  it.each([true, false])(
    "refreshes an existing PR branch only with matching tracking (%s)",
    async (tracksHead) => {
      const head = "a".repeat(40);
      let advanced = false;
      const { manager, git } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed(cleanStatus),
          listLocalBranchNames: () => Effect.succeed(["feature/test"]),
          readDefaultBranch: () => Effect.succeed("main"),
          readConfigValue: (_cwd, key) =>
            Effect.succeed(
              key === "branch.feature/test.remote"
                ? tracksHead
                  ? "origin"
                  : "other"
                : key === "branch.feature/test.merge"
                  ? "refs/heads/feature/test"
                  : null,
            ),
          resolveCommit: (_cwd, ref) =>
            Effect.succeed(ref === head || advanced ? head : "b".repeat(40)),
          fastForwardTo: () =>
            Effect.sync(() => {
              advanced = true;
            }),
        },
        gitHub: {
          pullRequest: {
            number: 42,
            title: "PR",
            url: "https://github.com/t3tools/f5/pull/42",
            baseRefName: "main",
            headRefName: "feature/test",
            headRefOid: head,
          },
        },
      });
      const checkout = Effect.runPromise(
        manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }),
      );
      if (tracksHead) expect((await checkout).isOnPullRequestHead).toBe(true);
      else {
        await expect(checkout).rejects.toThrow("does not track");
        expect(git.calls.checkoutBranch).toHaveLength(0);
        expect(git.calls.fastForwardTo).toHaveLength(0);
      }
      expect(git.calls.setBranchUpstream).toHaveLength(0);
    },
  );

  it("materializes a PR branch and creates a dedicated worktree", async () => {
    const worktreePath = "/tmp/f5-pr-worktree";
    const { manager, git } = await makeManager({
      gitCore: {
        statusDetails: () => Effect.succeed(cleanStatus),
        listBranches: () => Effect.succeed({ branches: [], isRepo: true, hasOriginRemote: true }),
        createWorktree: () =>
          Effect.succeed({ worktree: { path: worktreePath, branch: "feature/test" } }),
      },
    });

    const result = await Effect.runPromise(
      manager.preparePullRequestThread({ cwd, reference: "42", mode: "worktree" }),
    );

    expect(result).toMatchObject({ branch: "feature/test", worktreePath });
    expect(git.calls.fetchPullRequestBranch).toEqual([
      [{ cwd, prNumber: 42, branch: "feature/test", preserveExisting: true }],
    ]);
    expect(git.calls.createWorktree).toHaveLength(1);
  });

  it.each([
    ["an unrelated worktree that shares the fork head name", "main", 0],
    ["the fork PR's own worktree", "t3code/pr-42/main", 1],
  ] as const)(
    "configures tracking only when reusing %s",
    async (_label, branchName, upstreamWrites) => {
      const worktreePath = "/tmp/f5-existing-main-worktree";
      const pullRequestUrl = "https://github.com/t3tools/f5/pull/42";
      const { manager, git, github } = await makeManager({
        gitCore: {
          statusDetails: () => Effect.succeed({ ...cleanStatus, branch: branchName }),
          listBranches: () =>
            Effect.succeed({
              branches: [
                {
                  name: branchName,
                  isRemote: false,
                  current: false,
                  isDefault: false,
                  worktreePath,
                },
              ],
              isRepo: true,
              hasOriginRemote: true,
            }),
        },
        gitHub: {
          pullRequest: {
            number: 42,
            title: "Fork PR",
            url: pullRequestUrl,
            baseRefName: "main",
            headRefName: "main",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "contributor/f5",
            headRepositoryOwnerLogin: "contributor",
          },
        },
      });

      const result = await Effect.runPromise(
        manager.preparePullRequestThread({ cwd, reference: "42", mode: "worktree" }),
      );

      expect(result).toMatchObject({ branch: "t3code/pr-42/main", worktreePath });
      expect(git.calls.setBranchUpstream).toHaveLength(upstreamWrites);
      expect(github.cloneLookups).toEqual(
        upstreamWrites ? [{ cwd: worktreePath, repository: "contributor/f5", pullRequestUrl }] : [],
      );
      expect(git.calls.fetchPullRequestBranch).toHaveLength(0);
      expect(git.calls.createWorktree).toHaveLength(0);
    },
  );

  it("skips the project's setup script when the caller opts out", async () => {
    const projectId = ProjectId.makeUnsafe("setup-project");
    const prepare = (runSetupScript?: boolean) =>
      makeManager({
        projects: [
          {
            projectId,
            title: "Setup project",
            workspaceRoot: cwd,
            defaultModel: null,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "bun install",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
            createdAt: "2026-09-29T00:00:00Z",
            updatedAt: "2026-09-29T00:00:00Z",
            deletedAt: null,
          },
        ],
        gitCore: {
          statusDetails: () => Effect.succeed(cleanStatus),
          listBranches: () => Effect.succeed({ branches: [], isRepo: true, hasOriginRemote: true }),
          createWorktree: () =>
            Effect.succeed({ worktree: { path: "/tmp/f5-pr-worktree", branch: "feature/test" } }),
        },
      }).then(async ({ manager, git }) => {
        await Effect.runPromise(
          manager.preparePullRequestThread({
            cwd,
            reference: "42",
            mode: "worktree",
            ...(runSetupScript === undefined ? {} : { runSetupScript }),
          }),
        );
        return (git.calls.createWorktree[0]![0] as { preparation?: unknown }).preparation;
      });

    expect(await prepare()).toMatchObject({ runSetupScript: true, setupIdentity: "bun install" });
    expect(await prepare(false)).toMatchObject({ runSetupScript: false, setupIdentity: null });
  });

  it("rejects a stale expected PR head before checkout or fetch", async () => {
    const { manager, github, git } = await makeManager();

    await expect(
      Effect.runPromise(
        manager.preparePullRequestThread({
          cwd,
          reference: "42",
          mode: "worktree",
          expectedHeadOid: "outdated",
        }),
      ),
    ).rejects.toThrow("Pull request head changed before checkout");
    expect(github.calls.some((call) => call.startsWith("checkoutPullRequest:"))).toBe(false);
    expect(git.calls.fetchPullRequestBranch).toHaveLength(0);
  });
});

it("does not write tracking config if the index locks after PR checkout", async () => {
  let reads = 0;
  const { manager, git, github } = await makeManager({
    gitCore: {
      statusDetails: () =>
        ++reads === 1
          ? Effect.succeed({ ...cleanStatus, branch: "main" })
          : Effect.fail(
              new GitCommandError({
                operation: "status",
                command: "git status",
                cwd,
                detail: "Git index is locked.",
              }),
            ),
    },
    gitHub: {
      pullRequest: {
        number: 42,
        title: "Fork PR",
        url: "https://github.com/t3tools/f5/pull/42",
        baseRefName: "main",
        headRefName: "feature",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "contributor/f5",
        headRepositoryOwnerLogin: "contributor",
      },
    },
  });
  const result = await Effect.runPromise(
    manager.preparePullRequestThread({ cwd, reference: "42", mode: "local" }).pipe(Effect.result),
  );
  expect(result._tag).toBe("Failure");
  expect(github.calls).not.toContain("checkoutPullRequest:42");
  expect(git.calls.checkoutBranch).toHaveLength(1);
  expect(git.calls.setBranchUpstream).toEqual([]);
});

function forgeAccountFixture(): ForgeAccountsShape {
  const a = {
    id: "forge-account",
    provider: "gitlab" as const,
    host: "gitlab.com",
    login: "reviewer",
    viewerId: "42",
    generation: "1",
  };
  return {
    removeAccount: () => Effect.void,
    listAccounts: () => Effect.succeed([a]),
    saveAccount: () => Effect.succeed(a),
    getToken: () => Effect.succeed("token"),
    route: () => Effect.succeed(a),
    removeRouting: () => Effect.void,
    setRouting: () => Effect.void,
    listRouting: () => Effect.succeed([]),
    resolveAccount: ({ ref }) =>
      Effect.succeed({
        ...a,
        kind: a.provider,
        token: "token",
        repository: ref?.repository ?? "team/repo",
      }),
  };
}
it("preserves profile GitHub behavior when the account service has no managed host account", async () => {
  const fixture = forgeAccountFixture();
  const { manager, github } = await makeManager({
    forgeAccounts: {
      ...fixture,
      removeAccount: () => Effect.void,
      listAccounts: () => Effect.succeed([]),
      resolveAccount: () =>
        Effect.die("An empty account service must not resolve managed credentials"),
    },
    gitCore: {
      listRemotes: () => Effect.succeed([{ name: "origin", url: "git@github.com:team/repo.git" }]),
    },
  });
  await Effect.runPromise(manager.preparePullRequestThread({ cwd, reference: "7", mode: "local" }));
  expect(github.calls).toContain("getPullRequest:7");
});
it("routes native forge status and preserves dirty local work before checkout", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          iid: 7,
          title: "Native MR",
          web_url: "https://gitlab.com/team/repo/-/merge_requests/7",
          source_branch: "feature/test",
          target_branch: "main",
          state: "opened",
          sha: "head-sha",
        }),
        { status: 200 },
      ),
  );
  try {
    const { manager, git, github } = await makeManager({
      forgeAccounts: forgeAccountFixture(),
      gitCore: {
        listRemotes: () =>
          Effect.succeed([{ name: "origin", url: "git@gitlab.com:team/repo.git" }]),
        statusDetails: () => Effect.succeed(dirtyStatus),
      },
    });
    await expect(
      Effect.runPromise(manager.preparePullRequestThread({ cwd, reference: "7", mode: "local" })),
    ).rejects.toThrow("Commit or stash");
    expect(git.calls.fetchRemoteBranch).toHaveLength(0);
    expect(git.calls.checkoutBranch).toHaveLength(0);
    expect(github.calls).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("preserves an existing forge branch with a different commit", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          iid: 7,
          title: "Native MR",
          web_url: "https://gitlab.com/team/repo/-/merge_requests/7",
          source_branch: "feature/test",
          target_branch: "main",
          state: "opened",
          sha: "remote-sha",
        }),
        { status: 200 },
      ),
  );
  try {
    const { manager, git, github } = await makeManager({
      forgeAccounts: forgeAccountFixture(),
      gitCore: {
        listRemotes: () =>
          Effect.succeed([{ name: "origin", url: "git@gitlab.com:team/repo.git" }]),
        statusDetails: () => Effect.succeed(cleanStatus),
        listLocalBranchNames: () => Effect.succeed(["feature/test"]),
        resolveCommit: () => Effect.succeed("local-work-sha"),
      },
    });
    await expect(
      Effect.runPromise(manager.preparePullRequestThread({ cwd, reference: "7", mode: "local" })),
    ).rejects.toThrow("different commit");
    expect(git.calls.fetchRemoteBranch).toHaveLength(0);
    expect(git.calls.checkoutBranch).toHaveLength(0);
    expect(github.calls).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
