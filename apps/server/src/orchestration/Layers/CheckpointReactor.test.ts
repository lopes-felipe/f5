import { GitCore } from "../../git/Services/GitCore.ts";
import { makeFakeGitCore } from "../../git/testDoubles.ts";
import { withFixtureWorkspaceWrites } from "../testUtils/workspaceWrites.ts";
import { GitService, type GitServiceShape } from "../../git/Services/GitService.ts";
import { GitServiceLive } from "../../git/Layers/GitService.ts";
import { branchNameFromHeadRef } from "../../git/headBranch.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ProviderRuntimeEvent,
  ProviderSession,
  OrchestrationEvent,
  OrchestrationThread,
} from "@t3tools/contracts";
import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deferred, Effect, Exit, Layer, ManagedRuntime, PubSub, Scope, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { reserveCheckpointTurnCount } from "../checkpointTurnNumbers.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CheckpointStore,
  type CheckpointStoreShape,
} from "../../checkpointing/Services/CheckpointStore.ts";
import {
  CheckpointInvariantError,
  CheckpointUnsupportedError,
} from "../../checkpointing/Errors.ts";
import { GitCommandError } from "../../git/Errors.ts";
import { CheckpointReactorLive } from "./CheckpointReactor.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";
import {
  RuntimeReceiptBus,
  type OrchestrationRuntimeReceipt,
} from "../Services/RuntimeReceiptBus.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { makeProjectionTurnRepository } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { checkpointRefForThreadTurn } from "../../checkpointing/Utils.ts";
import {
  restoreCheckpointRepositories,
  scopedCheckpointRef,
} from "../../checkpointing/checkpointRepositories.ts";
import { ServerConfig } from "../../config.ts";

const asProjectId = (value: string): ProjectId => ProjectId.makeUnsafe(value);
const asTurnId = (value: string): TurnId => TurnId.makeUnsafe(value);

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: "codex";
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function createProviderServiceHarness(
  cwd: string,
  hasSession = true,
  sessionCwd = cwd,
  providerName: ProviderSession["provider"] = "codex",
) {
  const now = new Date().toISOString();
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const rollbackConversation = vi.fn(
    (_input: { readonly threadId: ThreadId; readonly numTurns: number }) => Effect.void,
  );

  const unsupported = <A>() =>
    Effect.die(new Error("Unsupported provider call in test")) as Effect.Effect<A, never>;
  const listSessions = () =>
    hasSession
      ? Effect.succeed([
          {
            provider: providerName,
            status: "ready",
            runtimeMode: "full-access",
            threadId: ThreadId.makeUnsafe("thread-1"),
            cwd: sessionCwd,
            createdAt: now,
            updatedAt: now,
          },
        ] satisfies ReadonlyArray<ProviderSession>)
      : Effect.succeed([] as ReadonlyArray<ProviderSession>);
  const service: ProviderServiceShape = {
    startSession: () => unsupported(),
    replaceSession: () => unsupported(),
    sendTurn: () => unsupported(),
    interruptTurn: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    respondToElicitation: () => unsupported(),
    stopSessionIf: () => Effect.succeed(false),
    stopSession: () => unsupported(),
    listStartingWorkspaces: () => Effect.succeed([]),
    listSessions,
    getSessionCapabilities: () => Effect.succeed(null),
    assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
    readThread: () => unsupported(),
    rollbackConversation,
    runOneOffPrompt: () => unsupported(),
    compactConversation: () => unsupported(),
    reloadMcpConfigForProject: () => unsupported(),
    streamEvents: Stream.fromPubSub(runtimeEventPubSub),
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  return {
    service,
    rollbackConversation,
    emit,
  };
}

async function waitForThread(
  engine: OrchestrationEngineShape,
  predicate: (thread: OrchestrationThread) => boolean,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<OrchestrationThread> => {
    const readModel = await Effect.runPromise(engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    if (thread && predicate(thread)) {
      return thread;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for thread state.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };
  return poll();
}

async function waitForEvent(
  engine: OrchestrationEngineShape,
  predicate: (event: OrchestrationEvent) => boolean,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  const poll = async () => {
    const events = await Effect.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    if (events.some(predicate)) {
      return events;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for orchestration event.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };
  return poll();
}

type WorkspaceSnapshot = ReadonlyMap<string, string>;

const fakeCheckpointSnapshots = new Map<string, Map<string, WorkspaceSnapshot>>();
const fakeCheckpointOids = new Map<string, Map<string, string>>();
let fakeCommitCounter = 0;

/** The workspace a capture records: everything but the nested repositories it excludes. */
function snapshotCapturedWorkspace(
  cwd: string,
  excludePaths: ReadonlyArray<string> = [],
): WorkspaceSnapshot {
  const excluded = excludePaths.map((entry) => entry.replace(/\/$/, ""));
  return new Map(
    [...snapshotWorkspace(cwd)].filter(([file]) => {
      const portable = file.split(path.sep).join("/");
      return !excluded.some((entry) => portable === entry || portable.startsWith(`${entry}/`));
    }),
  );
}

function snapshotWorkspace(cwd: string): WorkspaceSnapshot {
  const snapshot = new Map<string, string>();
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (directory === cwd && entry.name === ".git") {
        continue;
      }
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath);
      } else if (entry.isFile()) {
        snapshot.set(path.relative(cwd, absolutePath), fs.readFileSync(absolutePath, "utf8"));
      }
    }
  };
  visit(cwd);
  return snapshot;
}

function restoreWorkspace(cwd: string, snapshot: WorkspaceSnapshot): void {
  for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
    if (entry.name !== ".git") {
      fs.rmSync(path.join(cwd, entry.name), { recursive: true, force: true });
    }
  }
  for (const [relativePath, contents] of snapshot) {
    const absolutePath = path.join(cwd, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, contents, "utf8");
  }
}

function createUnifiedDiff(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .toSorted()
    .flatMap((filePath) => {
      const oldContents = before.get(filePath) ?? "";
      const newContents = after.get(filePath) ?? "";
      if (oldContents === newContents) {
        return [];
      }
      const oldLines = oldContents.split("\n").filter((line, index, lines) => {
        return index < lines.length - 1 || line.length > 0;
      });
      const newLines = newContents.split("\n").filter((line, index, lines) => {
        return index < lines.length - 1 || line.length > 0;
      });
      return [
        `diff --git a/${filePath} b/${filePath}`,
        `--- a/${filePath}`,
        `+++ b/${filePath}`,
        `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
        ...oldLines.map((line) => `-${line}`),
        ...newLines.map((line) => `+${line}`),
      ];
    })
    .join("\n");
}

const fakeCheckpointStore: CheckpointStoreShape = {
  isGitRepository: (cwd) => Effect.succeed(fs.existsSync(path.join(cwd, ".git"))),
  captureCheckpoint: ({ cwd, checkpointRef, excludePaths }) =>
    Effect.sync(() => {
      const snapshots = fakeCheckpointSnapshots.get(cwd) ?? new Map();
      snapshots.set(checkpointRef, snapshotCapturedWorkspace(cwd, excludePaths));
      fakeCheckpointSnapshots.set(cwd, snapshots);
      const commitOid = (++fakeCommitCounter).toString(16).padStart(40, "0");
      const oids = fakeCheckpointOids.get(cwd) ?? new Map();
      oids.set(checkpointRef, commitOid);
      fakeCheckpointOids.set(cwd, oids);
      return { commitOid, reusable: true };
    }),
  // Without a fingerprint every capture is a full one, as before the fast path.
  fingerprintWorkspace: () => Effect.succeed(null),
  reuseCheckpoint: () => Effect.succeed(false),
  hasCheckpointRef: ({ cwd, checkpointRef }) =>
    Effect.succeed(fakeCheckpointSnapshots.get(cwd)?.has(checkpointRef) ?? false),
  restoreCheckpoint: ({ cwd, checkpointRef }) =>
    Effect.sync(() => {
      const snapshot = fakeCheckpointSnapshots.get(cwd)?.get(checkpointRef);
      if (!snapshot) {
        return false;
      }
      restoreWorkspace(cwd, snapshot);
      return true;
    }),
  streamCheckpointDiff: () => Effect.die("unused"),
  diffCheckpoints: ({ cwd, fromCheckpointRef, toCheckpointRef }) =>
    Effect.gen(function* () {
      const snapshots = fakeCheckpointSnapshots.get(cwd);
      const before = snapshots?.get(fromCheckpointRef);
      const after = snapshots?.get(toCheckpointRef);
      if (!before || !after) {
        return yield* new CheckpointInvariantError({
          operation: "fakeCheckpointStore.diffCheckpoints",
          detail: `Missing checkpoint ${!before ? fromCheckpointRef : toCheckpointRef}.`,
        });
      }
      return createUnifiedDiff(before, after);
    }),
  readCheckpointRefs: () => Effect.succeed({}),
  deleteCheckpointRefs: ({ cwd, checkpointRefs }) =>
    Effect.sync(() => {
      const snapshots = fakeCheckpointSnapshots.get(cwd);
      for (const checkpointRef of checkpointRefs) {
        snapshots?.delete(checkpointRef);
        fakeCheckpointOids.get(cwd)?.delete(checkpointRef);
      }
    }),
};

/** Fingerprints a workspace by its captured contents and reuses commits like the live store. */
const fingerprintingCheckpointStore: CheckpointStoreShape = {
  ...fakeCheckpointStore,
  // Capturing clearly outlasts listing, as in a repository with fsmonitor, so the reactor
  // keeps fingerprinting however fast the machine is.
  captureCheckpoint: (input) =>
    Effect.sleep("50 millis").pipe(Effect.andThen(fakeCheckpointStore.captureCheckpoint(input))),
  fingerprintWorkspace: ({ cwd, excludePaths }) =>
    Effect.sync(() => JSON.stringify([...snapshotCapturedWorkspace(cwd, excludePaths)].toSorted())),
  reuseCheckpoint: ({ cwd, sourceRef, sourceOid, targetRef }) =>
    Effect.sync(() => {
      const oids = fakeCheckpointOids.get(cwd);
      const snapshot = fakeCheckpointSnapshots.get(cwd)?.get(sourceRef);
      if (oids?.get(sourceRef) !== sourceOid || snapshot === undefined) return false;
      fakeCheckpointSnapshots.get(cwd)!.set(targetRef, snapshot);
      oids.set(targetRef, sourceOid);
      return true;
    }),
};

function createGitRepository(initiallyGit = true) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "t3-checkpoint-handler-"));
  if (initiallyGit) fs.mkdirSync(path.join(cwd, ".git"));
  fs.writeFileSync(path.join(cwd, "README.md"), "v1\n", "utf8");
  return cwd;
}

function gitRefExists(cwd: string, ref: string): boolean {
  return fakeCheckpointSnapshots.get(cwd)?.has(ref) ?? false;
}

function gitShowFileAtRef(cwd: string, ref: string, filePath: string): string {
  const contents = fakeCheckpointSnapshots.get(cwd)?.get(ref)?.get(filePath);
  if (contents === undefined) {
    throw new Error(`Missing fake checkpoint file ${ref}:${filePath}.`);
  }
  return contents;
}

async function waitForGitFileAtRefContent(
  cwd: string,
  ref: string,
  filePath: string,
  expected: string,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastObserved = "<unread>";
  const poll = async (): Promise<void> => {
    try {
      lastObserved = gitShowFileAtRef(cwd, ref, filePath);
      if (lastObserved === expected) {
        return;
      }
    } catch (error) {
      lastObserved = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${ref}:${filePath} to equal ${JSON.stringify(expected)}. Last observed: ${JSON.stringify(lastObserved)}.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };
  return poll();
}

async function waitForGitRefExists(cwd: string, ref: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    if (gitRefExists(cwd, ref)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for git ref '${ref}'.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return poll();
  };
  return poll();
}

describe("CheckpointReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    OrchestrationEngineService | CheckpointReactor | CheckpointStore | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    fakeCheckpointSnapshots.clear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  async function createHarness(options?: {
    readonly gitService?: GitServiceShape;
    readonly initiallyGit?: boolean;
    readonly checkpointStore?: CheckpointStoreShape;
    readonly hasSession?: boolean;
    readonly seedFilesystemCheckpoints?: boolean;
    readonly projectWorkspaceRoot?: string;
    readonly threadWorktreePath?: string | null;
    readonly providerSessionCwd?: string;
    readonly stallStartupQuiescence?: boolean;
    readonly deferStart?: boolean;
    /** Records published receipts instead of using the live bus. */
    readonly receipts?: Array<OrchestrationRuntimeReceipt>;
  }) {
    const cwd = createGitRepository(options?.initiallyGit ?? true);
    tempDirs.push(cwd);
    const provider = createProviderServiceHarness(
      cwd,
      options?.hasSession ?? true,
      options?.providerSessionCwd ?? cwd,
      "codex",
    );
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
    );

    const layer = CheckpointReactorLive.pipe(
      Layer.provide(
        Layer.succeed(
          GitCore,
          makeFakeGitCore({
            inspectCheckoutIdentity: (target) =>
              Effect.gen(function* () {
                const branch = branchNameFromHeadRef(
                  options?.gitService
                    ? (yield* options.gitService.execute({
                        operation: "checkpoint.verifyBranch",
                        cwd: target,
                        args: ["symbolic-ref", "HEAD"],
                      })).stdout
                    : yield* Effect.try({
                        // A detached HEAD or a folder without Git has no branch.
                        try: () =>
                          execFileSync("git", ["symbolic-ref", "HEAD"], {
                            cwd: target,
                            encoding: "utf8",
                            stdio: ["ignore", "pipe", "ignore"],
                          }),
                        catch: () =>
                          new GitCommandError({
                            cwd: target,
                            operation: "checkpoint.verifyBranch",
                            command: "symbolic-ref",
                            detail: "HEAD is not on a branch",
                          }),
                      }),
                );
                return { canonicalRoot: target, commonDir: path.join(target, ".git"), branch };
              }),
          }).service,
        ),
      ),
      Layer.provide(
        options?.gitService ? Layer.succeed(GitService, options.gitService) : GitServiceLive,
      ),
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(
        options?.receipts
          ? Layer.succeed(RuntimeReceiptBus, {
              publish: (receipt) => Effect.sync(() => options.receipts!.push(receipt)),
              stream: Stream.empty,
            })
          : RuntimeReceiptBusLive,
      ),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provideMerge(
        Layer.succeed(CheckpointStore, options?.checkpointStore ?? fakeCheckpointStore),
      ),
      Layer.provideMerge(
        Layer.effect(
          ProjectionTurnRepository,
          Effect.map(makeProjectionTurnRepository, (repository) =>
            options?.stallStartupQuiescence
              ? { ...repository, listTerminalUnquiesced: Effect.never }
              : repository,
          ),
        ).pipe(Layer.provide(SqlitePersistenceMemory)),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(NodeServices.layer),
    );

    runtime = ManagedRuntime.make(layer);
    const engine = withFixtureWorkspaceWrites(
      await runtime.runPromise(Effect.service(OrchestrationEngineService)),
    );
    const reactor = await runtime.runPromise(Effect.service(CheckpointReactor));
    const checkpointStore = await runtime.runPromise(Effect.service(CheckpointStore));
    const start = async () => {
      scope = await Effect.runPromise(Scope.make("sequential"));
      await Effect.runPromise(reactor.start.pipe(Scope.provide(scope)));
    };
    if (!options?.deferStart) await start();
    const drain = () => Effect.runPromise(reactor.drain);

    const createdAt = new Date().toISOString();
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.makeUnsafe("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Test Project",
        workspaceRoot: options?.projectWorkspaceRoot ?? cwd,
        defaultModel: "gpt-5-codex",
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe("cmd-thread-create"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        model: "gpt-5-codex",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: options?.threadWorktreePath === undefined ? cwd : options.threadWorktreePath,
        createdAt,
      }),
    );

    if (options?.seedFilesystemCheckpoints ?? true) {
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
        }),
      );
      fs.writeFileSync(path.join(cwd, "README.md"), "v2\n", "utf8");
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
        }),
      );
      fs.writeFileSync(path.join(cwd, "README.md"), "v3\n", "utf8");
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 2),
        }),
      );
    }

    return {
      engine,
      reactor,
      provider,
      cwd,
      drain,
      start,
      sql: await runtime.runPromise(Effect.service(SqlClient.SqlClient)),
    };
  }

  it.each([
    { shared: false, checkout: "agent-selected", injected: false },
    { shared: false, checkout: "agent-selected", injected: true },
    // A tag that shares the branch's name must not make it read as heads/<name>.
    { shared: false, checkout: "agent-selected", tagged: true },
    // The folder is the identity, so a thread sharing it follows it as well.
    { shared: true, checkout: "agent-selected" },
    { shared: false, checkout: "t3code/abcdef01" },
  ])(
    "follows the folder's non-temporary branch at the end of a turn: %j",
    async ({ shared, checkout, injected, tagged }) => {
      const execute = vi.fn(() =>
        Effect.succeed({ code: 0, stdout: `refs/heads/${checkout}\n`, stderr: "" }),
      );
      const harness = await createHarness({
        seedFilesystemCheckpoints: false,
        ...(injected ? { gitService: { execute } } : {}),
      });
      execFileSync("git", ["init", `--initial-branch=${checkout}`], {
        cwd: harness.cwd,
        stdio: "ignore",
      });
      if (tagged) {
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@test.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
          ],
          { cwd: harness.cwd, stdio: "ignore" },
        );
        execFileSync("git", ["update-ref", `refs/tags/${checkout}`, "HEAD"], {
          cwd: harness.cwd,
          stdio: "ignore",
        });
      }
      const threadId = ThreadId.makeUnsafe("thread-1");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe("placeholder-branch"),
          threadId,
          branch: "t3code/1234abcd",
        }),
      );
      const createdAt = new Date().toISOString();
      if (shared)
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.makeUnsafe("shared-thread"),
            threadId: ThreadId.makeUnsafe("thread-2"),
            projectId: asProjectId("project-1"),
            title: "Shared",
            model: "gpt-5-codex",
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: "t3code/1234abcd",
            worktreePath: harness.cwd,
            createdAt,
          }),
        );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("branch-sync-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("branch-sync"),
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.makeUnsafe("branch-sync-done"),
        provider: "codex",
        createdAt,
        threadId,
        turnId: asTurnId("branch-sync"),
        payload: { state: "completed" },
      });
      const thread = await waitForThread(harness.engine, (entry) => entry.checkpoints.length === 1);
      const followed = checkout === "agent-selected";
      expect(thread.branch).toBe(followed ? checkout : "t3code/1234abcd");
      expect(thread.worktreePath).toBe(harness.cwd);
      expect(
        thread.activities
          .filter((activity) => activity.kind === "workspace.branch-changed")
          .map((activity) => activity.summary),
      ).toEqual(followed ? ["Now on agent-selected (was t3code/1234abcd)"] : []);
      if (injected)
        expect(execute).toHaveBeenCalledWith(
          expect.objectContaining({ operation: "checkpoint.verifyBranch" }),
        );
    },
  );

  it("does not block readiness on startup quiescence recovery", async () => {
    const harness = await createHarness({ stallStartupQuiescence: true });
    const readModel = await Effect.runPromise(harness.engine.getReadModel());

    expect(readModel.threads.some((thread) => thread.id === "thread-1")).toBe(true);
  });

  it("captures pre-turn baseline on turn.started and post-turn checkpoint on turn.completed", async () => {
    const diffCheckpoints = vi.fn(fakeCheckpointStore.diffCheckpoints);
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      checkpointStore: { ...fakeCheckpointStore, diffCheckpoints },
    });
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-capture"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.makeUnsafe("evt-turn-started-1"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-1"),
    });
    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-turn-completed-1"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: { state: "completed" },
    });

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.latestTurn?.turnId === "turn-1" && entry.checkpoints.length === 1,
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
    // Finalization keeps only per-file totals, so it skips the costly patch minimization.
    expect(diffCheckpoints).toHaveBeenCalledWith(
      expect.objectContaining({ options: { excludeGitImports: true, minimal: false } }),
    );
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0)),
    ).toBe(true);
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1)),
    ).toBe(true);
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
        "README.md",
      ),
    ).toBe("v1\n");
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
        "README.md",
      ),
    ).toBe("v2\n");
  });

  it("settles an overlapped checkpoint without replacing the next turn", async () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const first = TurnId.makeUnsafe("first");
    const second = TurnId.makeUnsafe("second");
    const firstRef = checkpointRefForThreadTurn(threadId, 1);
    const entered = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const capture = vi.fn<CheckpointStoreShape["captureCheckpoint"]>((input) =>
      Effect.gen(function* () {
        if (input.checkpointRef === firstRef) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }
        return yield* fakeCheckpointStore.captureCheckpoint(input);
      }),
    );
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      checkpointStore: { ...fakeCheckpointStore, captureCheckpoint: capture },
    });
    const session = (activeTurnId: TurnId | null, seconds: number) => {
      const createdAt = new Date(Date.UTC(2026, 3, 23, 10, 0, seconds)).toISOString();
      return Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`session-${seconds}`),
          threadId,
          session: {
            threadId,
            status: activeTurnId ? "running" : "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    };
    await session(first, 1);
    await session(null, 2);
    await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout("3 seconds")));
    try {
      await session(second, 3);
      const count = await Effect.runPromise(
        reserveCheckpointTurnCount(harness.sql, threadId, second),
      );
      expect(count).toBe(2);
      const createdAt = new Date(Date.UTC(2026, 3, 23, 10, 0, 3)).toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("late-first-diff-without-overlap-marker"),
          threadId,
          turnId: first,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.makeUnsafe("provider-diff:first"),
          status: "missing",
          completedAt: createdAt,
          files: [],
          createdAt,
        }),
      );
      expect(
        (await Effect.runPromise(harness.engine.getReadModel())).threads[0]?.latestTurn?.turnId,
      ).toBe(second);
      expect(
        await Effect.runPromise(
          harness.sql`SELECT latest_turn_id FROM projection_threads WHERE thread_id = ${threadId}`,
        ),
      ).toEqual([{ latest_turn_id: second }]);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("second-provider-diff"),
          threadId,
          turnId: second,
          checkpointTurnCount: count,
          checkpointRef: CheckpointRef.makeUnsafe("provider-diff:second"),
          status: "missing",
          completedAt: createdAt,
          files: [],
          createdAt,
        }),
      );
      expect(capture.mock.calls.map(([input]) => input.checkpointRef)).toEqual([firstRef]);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
    }

    await waitForEvent(
      harness.engine,
      (event) => event.type === "thread.turn-processing-quiesced" && event.payload.turnId === first,
    );
    const running = await waitForThread(
      harness.engine,
      (thread) => thread.latestTurn?.turnId === second && thread.checkpoints.length === 2,
    );
    expect(running.checkpoints[0]).toMatchObject({
      turnId: first,
      checkpointOverlappedAt: expect.any(String),
    });
    expect(running.activities.some((activity) => activity.kind === "checkpoint.overlapped")).toBe(
      true,
    );

    await session(null, 4);
    await waitForEvent(
      harness.engine,
      (event) =>
        event.type === "thread.turn-processing-quiesced" && event.payload.turnId === second,
    );
    expect(capture.mock.calls.map(([input]) => input.checkpointRef)).toEqual([
      firstRef,
      checkpointRefForThreadTurn(threadId, 2),
    ]);
  });

  it("reserves the older turn before the next turn's diff placeholder reserves its number", async () => {
    const harness = await createHarness({ deferStart: true, seedFilesystemCheckpoints: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const older = asTurnId("checkpoint-waiting-for-workspace");
    const later = asTurnId("checkpoint-diff-reserved-first");
    for (const [index, turnId] of [older, null, later].entries()) {
      const createdAt = new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`checkpoint-order-session-${index}`),
          threadId,
          session: {
            threadId,
            status: turnId ? "running" : "ready",
            activeTurnId: turnId,
            providerName: "codex",
            runtimeMode: "full-access",
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    }
    expect(await Effect.runPromise(reserveCheckpointTurnCount(harness.sql, threadId, later))).toBe(
      2,
    );
    expect(await Effect.runPromise(reserveCheckpointTurnCount(harness.sql, threadId, older))).toBe(
      1,
    );
  });

  it("settles historical turns without capturing newer files and exposes interrupted capture retry", async () => {
    const capture = vi.fn(fakeCheckpointStore.captureCheckpoint);
    const harness = await createHarness({
      deferStart: true,
      seedFilesystemCheckpoints: false,
      checkpointStore: { ...fakeCheckpointStore, captureCheckpoint: capture },
    });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const old = asTurnId("checkpoint-startup-old");
    const latest = asTurnId("checkpoint-startup-latest");
    for (const [index, turnId] of [old, null, latest, null].entries()) {
      const createdAt = new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe(`checkpoint-startup-session-${index}`),
          threadId,
          session: {
            threadId,
            status: turnId ? "running" : "ready",
            activeTurnId: turnId,
            providerName: "codex",
            runtimeMode: "full-access",
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    }
    await Effect.runPromise(harness.sql`INSERT INTO checkpoint_capture_attempts(thread_id, turn_id, attempted_at)
      VALUES (${threadId}, ${latest}, '2026-09-01T00:00:03.000Z')`);
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "newer edits\n");
    await harness.start();
    const settled = await waitForThread(
      harness.engine,
      (thread) =>
        thread.latestTurn?.turnId === latest && thread.latestTurn.processingQuiescedAt !== null,
    );
    expect(settled.activities).toContainEqual(
      expect.objectContaining({ kind: "checkpoint.capture.failed", turnId: latest, tone: "error" }),
    );
    expect(
      await Effect.runPromise(harness.sql`SELECT turn_id FROM projection_turns
      WHERE thread_id = ${threadId} AND processing_quiesced_at IS NOT NULL ORDER BY turn_id`),
    ).toEqual([{ turn_id: latest }, { turn_id: old }]);
    expect(capture).not.toHaveBeenCalled();
    const retryCapture = harness.reactor.retryCapture;
    if (!retryCapture) throw new Error("The live checkpoint reactor must support retries.");
    await Effect.runPromise(retryCapture({ threadId, turnId: latest }));
    expect(capture).toHaveBeenCalledOnce();
  });

  it("saves other repositories when a capture fails and attempts each turn only once", async () => {
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = asTurnId("partial-turn");
    const nestedCapture = vi.fn();
    let unavailable = true;
    const capture = vi.fn<CheckpointStoreShape["captureCheckpoint"]>((input) => {
      if (path.basename(input.cwd) === "unavailable") {
        nestedCapture(input.checkpointRef);
        if (unavailable)
          return Effect.fail(
            new CheckpointInvariantError({
              operation: "captureCheckpoint",
              detail: "Repository was unavailable",
            }),
          );
      }
      return fakeCheckpointStore.captureCheckpoint(input);
    });
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      checkpointStore: { ...fakeCheckpointStore, captureCheckpoint: capture },
    });
    fs.mkdirSync(path.join(harness.cwd, "unavailable", ".git"), { recursive: true });
    const completed = {
      type: "turn.completed" as const,
      turnId,
      threadId,
      provider: "codex" as const,
      eventId: EventId.makeUnsafe("partial-turn-completed"),
      createdAt: new Date().toISOString(),
      payload: { state: "completed" },
    };
    harness.provider.emit(completed);
    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-processing-quiesced");
    harness.provider.emit({ ...completed, eventId: EventId.makeUnsafe("duplicate-completion") });
    await harness.drain();
    const model = await Effect.runPromise(harness.engine.getReadModel());
    const thread = model.threads.find((entry) => entry.id === threadId)!;
    expect(thread.checkpoints).toHaveLength(1);
    expect(
      thread.activities.find((activity) => activity.summary === "Partial checkpoint captured"),
    ).toMatchObject({ payload: { skippedRepos: ["unavailable"], captureMs: expect.any(Number) } });
    expect(nestedCapture).toHaveBeenCalledTimes(1);
    unavailable = false;
    const later = { ...completed, turnId: asTurnId("after-partial-turn") };
    harness.provider.emit({
      ...later,
      type: "turn.started",
      eventId: EventId.makeUnsafe("after-partial-start"),
    });
    await harness.drain();
    harness.provider.emit({ ...later, eventId: EventId.makeUnsafe("after-partial-done") });
    await waitForThread(harness.engine, (entry) => entry.checkpoints.length === 2);
    const repo = { path: path.join(harness.cwd, "unavailable"), relativePath: "unavailable" };
    expect(nestedCapture.mock.calls.flat()).toEqual(
      [1, 2].map((count) => scopedCheckpointRef(checkpointRefForThreadTurn(threadId, count), repo)),
    );
    expect(
      await Effect.runPromise(
        fakeCheckpointStore.hasCheckpointRef({
          cwd: repo.path,
          checkpointRef: scopedCheckpointRef(checkpointRefForThreadTurn(threadId, 1), repo),
        }),
      ),
    ).toBe(false);
    const restoreCheckpoint = vi.fn<CheckpointStoreShape["restoreCheckpoint"]>(() =>
      Effect.succeed(true),
    );
    const rewind = await Effect.runPromise(
      restoreCheckpointRepositories(
        { ...fakeCheckpointStore, restoreCheckpoint },
        [{ path: harness.cwd, relativePath: "." }, repo],
        checkpointRefForThreadTurn(threadId, 1),
      ),
    );
    expect(rewind).toEqual({ restored: true, skipped: [repo] });
    expect(restoreCheckpoint.mock.calls.map(([input]) => input.cwd)).toEqual([harness.cwd]);
  });

  it("reuses unchanged repositories' checkpoints and diffs only the changed ones", async () => {
    const captureCheckpoint = vi.fn(fingerprintingCheckpointStore.captureCheckpoint);
    const reuseCheckpoint = vi.fn(fingerprintingCheckpointStore.reuseCheckpoint);
    const diffCheckpoints = vi.fn(fingerprintingCheckpointStore.diffCheckpoints);
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      checkpointStore: {
        ...fingerprintingCheckpointStore,
        captureCheckpoint,
        reuseCheckpoint,
        diffCheckpoints,
      },
    });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const repositories = {
      root: { path: harness.cwd, relativePath: "." },
      a: { path: path.join(harness.cwd, "a"), relativePath: "a" },
      b: { path: path.join(harness.cwd, "b"), relativePath: "b" },
    };
    for (const name of ["a", "b"] as const) {
      fs.mkdirSync(path.join(repositories[name].path, ".git"), { recursive: true });
      fs.writeFileSync(path.join(repositories[name].path, "file.txt"), "v1\n", "utf8");
    }
    const refFor = (name: keyof typeof repositories, turnCount: number) =>
      scopedCheckpointRef(checkpointRefForThreadTurn(threadId, turnCount), repositories[name]);
    const nameOf = (cwd: string) =>
      (Object.keys(repositories) as Array<keyof typeof repositories>).find(
        (name) => repositories[name].path === cwd,
      );
    const capturedAt = (turnCount: number) =>
      captureCheckpoint.mock.calls
        .map(([input]) => input)
        .filter((input) => input.checkpointRef === refFor(nameOf(input.cwd)!, turnCount))
        .map((input) => nameOf(input.cwd))
        .toSorted();
    const runTurn = async (turn: number) => {
      const turnId = asTurnId(`turn-${turn}`);
      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.makeUnsafe(`evt-reuse-started-${turn}`),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId,
        turnId,
      });
      await harness.drain();
      return async () => {
        harness.provider.emit({
          type: "turn.completed",
          eventId: EventId.makeUnsafe(`evt-reuse-completed-${turn}`),
          provider: "codex",
          createdAt: new Date().toISOString(),
          threadId,
          turnId,
          payload: { state: "completed" },
        });
        await waitForEvent(
          harness.engine,
          (event) =>
            event.type === "thread.turn-processing-quiesced" && event.payload.turnId === turnId,
        );
        return waitForThread(harness.engine, (entry) => entry.checkpoints.length === turn);
      };
    };

    // The baseline has nothing to reuse: every repository gets a full capture.
    const completeFirst = await runTurn(1);
    expect(capturedAt(0)).toEqual(["a", "b", "root"]);
    fs.writeFileSync(path.join(repositories.a.path, "file.txt"), "v2\n", "utf8");
    const first = await completeFirst();

    expect(capturedAt(1)).toEqual(["a"]);
    expect(reuseCheckpoint.mock.calls.map(([input]) => nameOf(input.cwd)).toSorted()).toEqual([
      "b",
      "root",
    ]);
    expect(fakeCheckpointOids.get(repositories.b.path)?.get(refFor("b", 1))).toBe(
      fakeCheckpointOids.get(repositories.b.path)?.get(refFor("b", 0)),
    );
    expect(diffCheckpoints.mock.calls.map(([input]) => nameOf(input.cwd))).toEqual(["a"]);
    expect(first.checkpoints[0]?.files).toEqual([
      expect.objectContaining({ path: "file.txt", repositoryPath: "a" }),
    ]);

    // An already-dirty file edited again is captured; a moved source ref is not reused.
    fakeCheckpointOids.get(repositories.b.path)!.set(refFor("b", 1), "f".repeat(40));
    reuseCheckpoint.mockClear();
    const completeSecond = await runTurn(2);
    fs.writeFileSync(path.join(repositories.a.path, "file.txt"), "v3\n", "utf8");
    const second = await completeSecond();

    expect(capturedAt(2)).toEqual(["a", "b"]);
    expect(reuseCheckpoint.mock.calls.map(([input]) => nameOf(input.cwd)).toSorted()).toEqual([
      "b",
      "root",
    ]);
    expect(second.checkpoints.find((entry) => entry.checkpointTurnCount === 2)?.files).toEqual([
      expect.objectContaining({ path: "file.txt", repositoryPath: "a" }),
    ]);
  });

  it("stops fingerprinting a repository where listing costs about as much as capturing", async () => {
    const listings: Array<string | undefined> = [];
    const captureCheckpoint = vi.fn(fingerprintingCheckpointStore.captureCheckpoint);
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      checkpointStore: {
        ...fingerprintingCheckpointStore,
        captureCheckpoint,
        fingerprintWorkspace: (input) =>
          Effect.sync(() => void listings.push(input.commitOid)).pipe(
            Effect.andThen(Effect.sleep("200 millis")),
            Effect.andThen(fingerprintingCheckpointStore.fingerprintWorkspace(input)),
          ),
      },
    });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = asTurnId("turn-costly");
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.makeUnsafe("evt-costly-started"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      turnId,
    });
    await harness.drain();
    // The baseline measured a listing slower than its capture.
    expect(listings).toHaveLength(2);
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-costly-completed"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.engine,
      (entry) =>
        entry.latestTurn?.turnId === turnId && entry.latestTurn.processingQuiescedAt !== null,
    );
    await harness.drain();
    expect(listings).toHaveLength(2);
    expect(captureCheckpoint).toHaveBeenCalledTimes(2);
  });

  it("captures and quiesces from the durable domain completion path without turn.completed", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.makeUnsafe("thread-1");
    const turnId = asTurnId("turn-domain-only");
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.makeUnsafe("evt-domain-only-started"),
      provider: "codex",
      createdAt: "2026-04-23T10:00:00.000Z",
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "domain-only\n", "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.makeUnsafe("cmd-domain-only-placeholder"),
        threadId,
        turnId,
        completedAt: "2026-04-23T10:00:01.000Z",
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "missing",
        files: [],
        checkpointTurnCount: 1,
        assistantMessageId: MessageId.makeUnsafe("assistant-domain-only"),
        createdAt: "2026-04-23T10:00:01.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("domain-only-terminal-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-04-23T10:00:02.000Z",
        },
        createdAt: "2026-04-23T10:00:02.000Z",
      }),
    );

    const events = await waitForEvent(
      harness.engine,
      (event) => event.type === "thread.turn-processing-quiesced",
    );
    const eventTypes = events.map((event) => event.type);
    expect(eventTypes).toContain("thread.turn-diff-completed");
    expect(eventTypes).toContain("thread.activity-appended");
    expect(eventTypes).toContain("thread.turn-processing-quiesced");
    expect(eventTypes.indexOf("thread.turn-processing-quiesced")).toBeGreaterThan(
      eventTypes.lastIndexOf("thread.activity-appended"),
    );
    expect(
      gitShowFileAtRef(harness.cwd, checkpointRefForThreadTurn(threadId, 1), "README.md"),
    ).toBe("domain-only\n");
  });

  it.each(["turn.completed", "turn.aborted"] as const)(
    "captures only the final edits on %s, not mid-turn placeholders",
    async (terminalType) => {
      const harness = await createHarness({ seedFilesystemCheckpoints: false });

      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.makeUnsafe("evt-turn-started-refresh"),
        provider: "codex",
        createdAt: "2026-04-23T10:00:00.000Z",
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-refresh"),
      });
      await waitForGitRefExists(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
      );

      fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("cmd-turn-refresh-placeholder-1"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnId: asTurnId("turn-refresh"),
          completedAt: "2026-04-23T10:00:01.000Z",
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
          status: "missing",
          files: [],
          checkpointTurnCount: 1,
          assistantMessageId: MessageId.makeUnsafe("assistant-refresh"),
          createdAt: "2026-04-23T10:00:01.000Z",
        }),
      );

      await harness.drain();
      expect(
        gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1)),
      ).toBe(false);

      fs.writeFileSync(path.join(harness.cwd, "README.md"), "v3\n", "utf8");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("cmd-turn-refresh-placeholder-2"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnId: asTurnId("turn-refresh"),
          completedAt: "2026-04-23T10:00:02.000Z",
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
          status: "missing",
          files: [],
          checkpointTurnCount: 1,
          assistantMessageId: MessageId.makeUnsafe("assistant-refresh"),
          createdAt: "2026-04-23T10:00:02.000Z",
        }),
      );

      fs.writeFileSync(path.join(harness.cwd, "README.md"), "v4\n");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("actual-reply-text"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          messageId: MessageId.makeUnsafe("actual-final-reply"),
          delta: "Final answer",
          turnId: asTurnId("turn-refresh"),
          createdAt: "2026-04-23T10:00:02.500Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.makeUnsafe("actual-reply-before-checkpoint"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          messageId: MessageId.makeUnsafe("actual-final-reply"),
          turnId: asTurnId("turn-refresh"),
          createdAt: "2026-04-23T10:00:02.500Z",
        }),
      );
      harness.provider.emit({
        type: terminalType,
        eventId: EventId.makeUnsafe("terminal-final-edits"),
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-refresh"),
        createdAt: "2026-04-23T10:00:03.000Z",
        ...(terminalType === "turn.completed"
          ? { payload: { state: "completed" as const } }
          : { payload: {} }),
      } as LegacyProviderRuntimeEvent);
      await waitForGitFileAtRefContent(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
        "README.md",
        "v4\n",
      );

      const thread = await waitForThread(
        harness.engine,
        (entry) =>
          entry.latestTurn?.turnId === "turn-refresh" &&
          entry.checkpoints.length === 1 &&
          entry.checkpoints[0]?.checkpointTurnCount === 1,
      );
      expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
      expect(thread.checkpoints[0]?.assistantMessageId).toBe("actual-final-reply");
      expect(thread.latestTurn?.assistantMessageId).toBe("actual-final-reply");
    },
  );

  it("ignores auxiliary thread turn completion while primary turn is active", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-primary-running"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-main"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.makeUnsafe("evt-turn-started-main"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-main"),
    });
    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-turn-completed-aux"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-aux"),
      payload: { state: "completed" },
    });

    await harness.drain();
    const midReadModel = await Effect.runPromise(harness.engine.getReadModel());
    const midThread = midReadModel.threads.find(
      (entry) => entry.id === ThreadId.makeUnsafe("thread-1"),
    );
    expect(midThread?.checkpoints).toHaveLength(0);

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-turn-completed-main"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-main"),
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.engine,
      (entry) => entry.latestTurn?.turnId === "turn-main" && entry.checkpoints.length === 1,
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
  });

  it.each(["absent", "lookup-failed", "git-init"])(
    "captures completion without a baseline: %s",
    async (scenario) => {
      const diffCheckpoints = vi.fn(fakeCheckpointStore.diffCheckpoints);
      const harness = await createHarness({
        seedFilesystemCheckpoints: false,
        initiallyGit: scenario !== "git-init",
        checkpointStore: {
          ...fakeCheckpointStore,
          diffCheckpoints,
          hasCheckpointRef:
            scenario === "lookup-failed"
              ? () =>
                  Effect.fail(
                    new CheckpointInvariantError({
                      operation: "lookup",
                      detail: "baseline unavailable",
                    }),
                  )
              : fakeCheckpointStore.hasCheckpointRef,
        },
      });
      const createdAt = new Date().toISOString();

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("cmd-session-set-missing-baseline-diff"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          session: {
            threadId: ThreadId.makeUnsafe("thread-1"),
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      if (scenario === "git-init") {
        harness.provider.emit({
          type: "turn.started",
          eventId: EventId.makeUnsafe("before-git-init"),
          provider: "codex",
          createdAt,
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnId: asTurnId("turn-missing-baseline"),
        });
        await harness.drain();
        expect(
          gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0)),
        ).toBe(false);
        fs.mkdirSync(path.join(harness.cwd, ".git"));
      }
      fs.writeFileSync(path.join(harness.cwd, "README.md"), "saved without baseline\n");
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.makeUnsafe("evt-turn-completed-missing-baseline"),
        provider: "codex",

        createdAt: new Date().toISOString(),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-missing-baseline"),
        payload: { state: "completed" },
      });

      await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
      const thread = await waitForThread(harness.engine, (entry) => entry.checkpoints.length === 1);

      expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
      expect(
        thread.activities.some((activity) => activity.kind === "checkpoint.capture.failed"),
      ).toBe(true);
      const warning = thread.activities.find(
        (activity) => activity.kind === "checkpoint.capture.failed",
      );
      expect(warning?.tone).toBe("info");
      expect(warning?.summary).toContain("diff summary unavailable");
      expect(diffCheckpoints).not.toHaveBeenCalled();
      expect(thread.checkpoints[0]?.files).toEqual([]);
      expect(
        gitShowFileAtRef(
          harness.cwd,
          checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
          "README.md",
        ),
      ).toBe("saved without baseline\n");
    },
  );

  it("captures pre-turn baseline from project workspace root when thread worktree is unset", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("cmd-turn-start-for-baseline"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        message: {
          messageId: MessageId.makeUnsafe("message-user-1"),
          role: "user",
          text: "start turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: new Date().toISOString(),
      }),
    );

    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
    );
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
        "README.md",
      ),
    ).toBe("v1\n");
  });

  it("does not snapshot imported history but captures the first new turn normally", async () => {
    const captureCheckpoint = vi.fn(fakeCheckpointStore.captureCheckpoint);
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
      checkpointStore: { ...fakeCheckpointStore, captureCheckpoint },
    });
    const createdAt = new Date().toISOString();
    const threadId = ThreadId.makeUnsafe("imported-history");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.import",
        commandId: CommandId.makeUnsafe("import-history"),
        projectId: ProjectId.makeUnsafe("project-1"),
        threadId,
        title: "Imported",
        model: "gpt-5.4",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
        expectedWorkspaceRoot: harness.cwd,
        messages: [{ role: "user", text: "Old prompt", createdAt }],
      }),
    );
    await harness.drain();
    expect(captureCheckpoint).not.toHaveBeenCalled();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe("first-import-turn"),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe("new-prompt"),
          role: "user",
          text: "Continue",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt,
      }),
    );
    await harness.drain();
    expect(captureCheckpoint).toHaveBeenCalledTimes(1);
  });

  it("captures turn completion checkpoint from project workspace root when provider session cwd is unavailable", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-missing-provider-cwd"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-missing-cwd"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-turn-completed-missing-provider-cwd"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-missing-cwd"),
      payload: { state: "completed" },
    });

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1)),
    ).toBe(true);
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
        "README.md",
      ),
    ).toBe("v2\n");
  });

  it("ignores non-v2 checkpoint.captured runtime events", async () => {
    const harness = await createHarness();
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-checkpoint-captured"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "checkpoint.captured",
      eventId: EventId.makeUnsafe("evt-checkpoint-captured-3"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-3"),
      turnCount: 3,
      status: "completed",
    });

    await harness.drain();
    const readModel = await Effect.runPromise(harness.engine.getReadModel());
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.makeUnsafe("thread-1"));
    expect(thread?.checkpoints.some((checkpoint) => checkpoint.checkpointTurnCount === 3)).toBe(
      false,
    );
  });

  it.each([
    { scenario: "unsupported", failureTones: [] },
    { scenario: "git-failure", failureTones: ["error"] },
  ] as const)(
    "settles the turn without a checkpoint and reports only real failures: $scenario",
    async ({ scenario, failureTones }) => {
      let repair = false;
      const captureCheckpoint = vi.fn<CheckpointStoreShape["captureCheckpoint"]>((input) =>
        repair
          ? fakeCheckpointStore.captureCheckpoint(input)
          : scenario === "unsupported"
            ? Effect.fail(
                new CheckpointUnsupportedError({
                  operation: "test.capture",
                  cwd: input.cwd,
                  detail: "The workspace directory is ignored by its Git repository.",
                }),
              )
            : Effect.fail(
                new GitCommandError({
                  operation: "test.capture",
                  command: "git add",
                  cwd: input.cwd,
                  detail: "capture failed",
                }),
              ),
      );
      const hasCheckpointRef = vi.fn(fakeCheckpointStore.hasCheckpointRef);
      const receipts: Array<OrchestrationRuntimeReceipt> = [];
      const harness = await createHarness({
        seedFilesystemCheckpoints: false,
        checkpointStore: { ...fakeCheckpointStore, captureCheckpoint, hasCheckpointRef },
        receipts,
      });
      const threadId = ThreadId.makeUnsafe("thread-1");
      const turnId = asTurnId("turn-unsupported");

      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.makeUnsafe("evt-turn-started-unsupported"),
        provider: "codex",
        createdAt: "2026-04-23T10:00:00.000Z",
        threadId,
        turnId,
      });
      await harness.drain();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("cmd-unsupported-placeholder"),
          threadId,
          turnId,
          completedAt: "2026-04-23T10:00:01.000Z",
          checkpointRef: checkpointRefForThreadTurn(threadId, 1),
          status: "missing",
          files: [],
          checkpointTurnCount: 1,
          assistantMessageId: MessageId.makeUnsafe("assistant-unsupported"),
          createdAt: "2026-04-23T10:00:01.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("cmd-session-set-unsupported"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-04-23T10:00:02.000Z",
          },
          createdAt: "2026-04-23T10:00:02.000Z",
        }),
      );
      await waitForEvent(
        harness.engine,
        (event) => event.type === "thread.turn-processing-quiesced",
      );
      await harness.drain();

      const thread = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(captureCheckpoint).toHaveBeenCalledTimes(2);
      // Only the turn-start lookup; the turn capture fails before reading a baseline.
      expect(hasCheckpointRef).toHaveBeenCalledTimes(1);
      expect(receipts).toEqual([
        {
          type: "turn.processing.quiesced",
          threadId,
          turnId,
          createdAt: expect.any(String),
        },
      ]);
      expect(thread?.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["missing"]);
      expect(
        thread?.activities
          .filter((activity) => activity.kind === "checkpoint.capture.failed")
          .map((activity) => activity.tone),
      ).toEqual(failureTones);
      harness.provider.emit({
        type: "turn.completed",
        provider: "codex",
        threadId,
        turnId,
        eventId: EventId.makeUnsafe("duplicate-terminal-notice"),
        createdAt: "2026-04-23T10:00:02.000Z",
        payload: { state: "completed" },
      });
      await harness.drain();
      expect(captureCheckpoint).toHaveBeenCalledTimes(2);
      repair = true;
      await Effect.runPromise(harness.reactor.retryCapture!({ threadId, turnId }));
      expect(captureCheckpoint).toHaveBeenCalledTimes(3);
      const saved = (await Effect.runPromise(harness.engine.getReadModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(saved?.checkpoints[0]?.status).toBe("ready");
    },
  );

  it("continues processing runtime events after a single checkpoint runtime failure", async () => {
    const nonRepositorySessionCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "t3-checkpoint-runtime-non-repo-"),
    );
    tempDirs.push(nonRepositorySessionCwd);

    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      providerSessionCwd: nonRepositorySessionCwd,
    });
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-non-repo-runtime"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.makeUnsafe("evt-runtime-capture-failure"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-runtime-failure"),
      payload: { state: "completed" },
    });

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.makeUnsafe("evt-turn-started-after-runtime-failure"),
      provider: "codex",

      createdAt: new Date().toISOString(),
      threadId: ThreadId.makeUnsafe("thread-1"),
      turnId: asTurnId("turn-after-runtime-failure"),
    });

    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0),
    );
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 0)),
    ).toBe(true);
  });

  it.each([false, true])(
    "completes provider revert when stale ref removal fails: %s",
    async (failDeletion) => {
      const harness = await createHarness({
        ...(failDeletion
          ? {
              checkpointStore: {
                ...fakeCheckpointStore,
                deleteCheckpointRefs: () =>
                  Effect.fail(
                    new CheckpointInvariantError({
                      operation: "deleteCheckpointRefs",
                      detail: "Ref is locked by another Git process.",
                    }),
                  ),
              },
            }
          : {}),
      });
      const createdAt = new Date().toISOString();

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.makeUnsafe("cmd-session-set"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          session: {
            threadId: ThreadId.makeUnsafe("thread-1"),
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("cmd-diff-1"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnId: asTurnId("turn-1"),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
          status: "ready",
          files: [],
          checkpointTurnCount: 1,
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.makeUnsafe("cmd-diff-2"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnId: asTurnId("turn-2"),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 2),
          status: "ready",
          files: [],
          checkpointTurnCount: 2,
          createdAt,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.checkpoint.revert",
          commandId: CommandId.makeUnsafe("cmd-revert-request"),
          threadId: ThreadId.makeUnsafe("thread-1"),
          turnCount: 1,
          createdAt,
        }),
      );

      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
      const thread = await waitForThread(harness.engine, (entry) => entry.checkpoints.length === 1);

      expect(thread.latestTurn?.turnId).toBe("turn-1");
      expect(thread.checkpoints).toHaveLength(1);
      expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
      expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);
      expect(harness.provider.rollbackConversation).toHaveBeenCalledWith({
        threadId: ThreadId.makeUnsafe("thread-1"),
        numTurns: 1,
      });
      expect(fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8")).toBe("v2\n");
      expect(
        gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 2)),
      ).toBe(failDeletion);
    },
  );

  it("processes consecutive revert requests with deterministic rollback sequencing", async () => {
    const harness = await createHarness();
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe("cmd-session-set-inline-revert"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        session: {
          threadId: ThreadId.makeUnsafe("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.makeUnsafe("cmd-inline-revert-diff-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 1),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.makeUnsafe("cmd-inline-revert-diff-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.makeUnsafe("thread-1"), 2),
        status: "ready",
        files: [],
        checkpointTurnCount: 2,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.makeUnsafe("cmd-sequenced-revert-request-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 1,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.makeUnsafe("cmd-sequenced-revert-request-0"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 0,
        createdAt,
      }),
    );

    const deadline = Date.now() + 2000;
    const waitForRollbackCalls = async (): Promise<void> => {
      if (harness.provider.rollbackConversation.mock.calls.length >= 2) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for rollbackConversation calls.");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return waitForRollbackCalls();
    };
    await waitForRollbackCalls();

    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(2);
    expect(harness.provider.rollbackConversation.mock.calls[0]?.[0]).toEqual({
      threadId: ThreadId.makeUnsafe("thread-1"),
      numTurns: 1,
    });
    expect(harness.provider.rollbackConversation.mock.calls[1]?.[0]).toEqual({
      threadId: ThreadId.makeUnsafe("thread-1"),
      numTurns: 1,
    });
  });

  it("appends an error activity when revert is requested without an active session", async () => {
    const harness = await createHarness({ hasSession: false });
    const createdAt = new Date().toISOString();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.makeUnsafe("cmd-revert-no-session"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        turnCount: 1,
        createdAt,
      }),
    );

    const thread = await waitForThread(harness.engine, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.revert.failed"),
    );

    expect(thread.activities.some((activity) => activity.kind === "checkpoint.revert.failed")).toBe(
      true,
    );
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
  });
});
