import { randomUUID, createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { Data, Effect, Option, Schema, Semaphore } from "effect";
import {
  ClaudeSettings,
  CodexSettings,
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type ServerSettings,
} from "@t3tools/contracts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration";
import { buildAccountExecutionEnvironment } from "../providerProcessEnv";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout";
import { makeClaudeEnvironment, resolveClaudeConfigDir } from "../provider/Drivers/ClaudeHome";
import type { ServerConfigShape } from "../config";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine";
import type { ProviderSessionDirectoryShape } from "../provider/Services/ProviderSessionDirectory";
import { AgentSessionScanner, type AgentSessionHome } from "./AgentSessionScanner";
import { readClaudeResumeCandidate } from "../provider/claudeResumeState";
import { readResumeCursorThreadId } from "../codexAppServerManager";
import {
  isImportedSessionMessage,
  planImportedSessionHistory,
} from "../orchestration/importedSessionHistory";

export const resolveAgentSessionHomes = Effect.fn("resolveAgentSessionHomes")(function* (
  settings: ServerSettings,
  config: Pick<ServerConfigShape, "profile" | "stateDir">,
) {
  const sources: AgentSessionHome[] = [];
  for (const [id, entry] of Object.entries(deriveProviderInstanceConfigMap(settings))) {
    if (entry.driver !== "codex" && entry.driver !== "claudeAgent") continue;
    const environment = buildAccountExecutionEnvironment({
      purpose: "provider",
      profile: config.profile,
      stateDir: config.stateDir,
      baseEnv: process.env,
      instance: entry.environment,
    });
    if (entry.driver === "codex") {
      const decoded = Schema.decodeUnknownOption(CodexSettings)(entry.config ?? {});
      if (Option.isNone(decoded)) continue;
      // Managed instances without an assigned home cannot launch. Do not fall
      // through to the operating-system account's ambient Codex history.
      if (config.profile?.isDefault === false && !decoded.value.homePath.trim()) continue;
      const layout = yield* resolveCodexHomeLayout(
        decoded.value,
        config.profile?.isDefault === false,
        environment.CODEX_HOME,
      );
      sources.push({
        provider: "codex",
        instanceId: ProviderInstanceId.make(id),
        home: layout.effectiveHomePath ?? layout.sharedHomePath,
        ...(layout.mode === "authOverlay" ? { sharedHome: layout.sharedHomePath } : {}),
      });
    } else {
      const decoded = Schema.decodeUnknownOption(ClaudeSettings)(entry.config ?? {});
      if (Option.isNone(decoded)) continue;
      const env = yield* makeClaudeEnvironment(decoded.value, environment);
      sources.push({
        provider: "claudeAgent",
        instanceId: ProviderInstanceId.make(id),
        home: resolveClaudeConfigDir(env),
      });
    }
  }
  return sources;
});

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
class AgentSessionImportError extends Data.TaggedError("AgentSessionImportError")<{
  readonly message: string;
}> {}
interface AgentSessionImporterInput {
  request: AgentSessionImportInput;
  scanner: AgentSessionScanner;
  homes: ReadonlyArray<AgentSessionHome>;
  engine: Pick<OrchestrationEngineShape, "getReadModel" | "dispatch">;
  directory: Pick<ProviderSessionDirectoryShape, "upsert" | "listBindings" | "removePendingImport">;
}

const projectImports = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

export const importAgentSessionProject = Effect.fn("importAgentSessionProject")(function* (
  input: AgentSessionImporterInput,
) {
  const key = input.request.expectedWorkspaceRoot;
  // Hold the project from snapshot validation through dispatch so an older file
  // read cannot reach the engine after a newer import for the same project.
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const entry = projectImports.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      entry.users++;
      projectImports.set(key, entry);
      return entry;
    }),
    ({ semaphore }) => semaphore.withPermits(1)(importScannedProject(input)),
    (entry) =>
      Effect.sync(() => {
        if (--entry.users === 0) projectImports.delete(key);
      }),
  );
});

const importScannedProject = Effect.fnUntraced(function* (input: AgentSessionImporterInput) {
  const { candidate, offset } = yield* Effect.try({
    try: () => {
      const candidate = input.scanner.get(
        input.request.candidateId,
        input.request.expectedWorkspaceRoot,
      );
      return { candidate, offset: input.scanner.offset(candidate, input.request.continuation) };
    },
    catch: () =>
      new AgentSessionImportError({
        message: "Scan for projects again before importing this history.",
      }),
  });
  let bytes = 0;
  let truncated = false;
  const sources: typeof candidate.transcripts = [];
  for (const source of candidate.transcripts) {
    if (sources.length >= 100 || bytes + source.size > 64 * 1024 * 1024) {
      truncated = true;
      break;
    }
    sources.push(source);
    bytes += source.size;
  }
  if (offset > sources.length)
    return yield* new AgentSessionImportError({
      message: "The history continuation is outside the import limit.",
    });
  const cwd = candidate.summary.path;
  yield* Effect.tryPromise({
    try: async () => {
      if ((await realpath(cwd)) !== cwd) throw new Error("Project path changed.");
    },
    catch: () =>
      new AgentSessionImportError({
        message: "The project directory changed. Scan for projects again.",
      }),
  });
  const model = yield* input.engine.getReadModel();
  const projects = model.projects.filter((project) => project.deletedAt === null);
  const roots = yield* Effect.promise(() =>
    Promise.all(
      projects.map((project) => realpath(project.workspaceRoot).catch(() => project.workspaceRoot)),
    ),
  );
  const existing = projects[roots.indexOf(cwd)];
  const projectId = existing?.id ?? ProjectId.makeUnsafe(randomUUID());
  if (!existing)
    yield* input.engine.dispatch({
      type: "project.create",
      commandId: CommandId.make(randomUUID()),
      projectId,
      title: candidate.summary.title,
      workspaceRoot: cwd,
      createdAt: new Date().toISOString(),
    });
  const threadIds: ThreadId[] = [];
  let skippedCount = 0;
  if (input.request.includeHistory) {
    const knownBindings = yield* input.directory.listBindings();
    // Each RPC dispatches at most one thread. A busy project cannot outlive
    // the client deadline while importing dozens more threads in the background.
    for (const source of sources.slice(offset, offset + 1)) {
      const home = input.homes.find(
        (home) =>
          home.provider === source.source.provider &&
          home.instanceId === source.source.instanceId &&
          home.home === source.source.home &&
          home.sharedHome === source.source.sharedHome,
      );
      if (!home) {
        skippedCount++;
        continue;
      }
      const result = yield* Effect.gen(function* () {
        const history = yield* Effect.tryPromise({
          try: (signal) => input.scanner.read(source, cwd, signal),
          catch: () =>
            new AgentSessionImportError({
              message: "The session could not be imported. Scan again before retrying.",
            }),
        });
        if (!history || history.messages.length === 0) return null;
        const threadId = ThreadId.makeUnsafe(
          "import:" + digest(projectId + ":" + home.instanceId + ":" + history.providerSessionId),
        );
        const current = yield* input.engine.getReadModel();
        const known = knownBindings.find(
          (binding) =>
            binding.provider === history.source &&
            (binding.providerInstanceId ?? binding.provider) === home.instanceId &&
            (history.source === "codex"
              ? readResumeCursorThreadId(binding.resumeCursor)
              : readClaudeResumeCandidate(binding.resumeCursor)) === history.providerSessionId,
        );
        if (known && known.threadId !== threadId) {
          const existingThread = current.threads.find((thread) => thread.id === known.threadId);
          if (existingThread) return existingThread.deletedAt === null ? existingThread.id : null;
        }
        const prior = current.threads.find((thread) => thread.id === threadId);
        if (prior && (prior.deletedAt || prior.projectId !== projectId)) return null;
        if (
          prior &&
          (prior.latestTurn ||
            prior.session ||
            prior.messages.some((message) => !isImportedSessionMessage(threadId, message)))
        ) {
          return threadId;
        }
        const update = prior
          ? planImportedSessionHistory(threadId, prior, history.messages, history.truncated)
          : null;
        const resumeCursor =
          history.source === "codex"
            ? { threadId: history.providerSessionId }
            : { threadId, resume: history.providerSessionId };
        const historyImportId = randomUUID();
        // Publish the binding first. The directory's shared thread lock and
        // insert-if-absent rule prevent a retry from replacing a live session.
        if (known?.threadId !== threadId)
          yield* input.directory.upsert(
            {
              threadId,
              projectId,
              provider: history.source,
              providerInstanceId: home.instanceId,
              status: "stopped",
              runtimeMode: "approval-required",
              resumeCursor,
              runtimePayload: { cwd, historyImportId },
            },
            { onConflict: "ignore" },
          );
        if (
          update &&
          !update.hasExtraMessages &&
          update.changed.length === 0 &&
          update.removed.length === 0 &&
          !update.needsNotice
        ) {
          truncated ||= history.truncated;
          return threadId;
        }
        const selectedModel = history.model ?? DEFAULT_MODEL_BY_PROVIDER[history.source];
        yield* input.engine
          .dispatch({
            type: "thread.import",
            commandId: CommandId.make(randomUUID()),
            threadId,
            projectId,
            title: history.title,
            model: selectedModel,
            modelSelection: { instanceId: home.instanceId, model: selectedModel },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: history.createdAt,
            expectedWorkspaceRoot: existing?.workspaceRoot ?? cwd,
            messages: history.messages,
            truncated: history.truncated,
          })
          .pipe(
            Effect.tapError((error) => {
              // These errors prove the command was rejected before persistence.
              // Retain the staging binding when delivery/persistence is uncertain.
              if (
                error._tag !== "OrchestrationCommandInvariantError" &&
                error._tag !== "OrchestrationCommandPreviouslyRejectedError" &&
                error._tag !== "OrchestrationOverloadError"
              )
                return Effect.void;
              return Effect.gen(function* () {
                const latest = yield* input.engine.getReadModel();
                if (!latest.threads.some((thread) => thread.id === threadId))
                  yield* input.directory.removePendingImport(threadId, historyImportId);
              }).pipe(Effect.ignore);
            }),
          );
        truncated ||= history.truncated;
        return threadId;
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (result) threadIds.push(result);
      else skippedCount++;
    }
  }
  input.scanner.keepAlive(candidate);
  return {
    projectId,
    threadIds,
    skippedCount,
    truncated,
    ...(input.request.includeHistory && offset + 1 < sources.length
      ? { continuation: input.scanner.continuation(candidate, offset + 1) }
      : {}),
  } satisfies AgentSessionImportResult;
});
