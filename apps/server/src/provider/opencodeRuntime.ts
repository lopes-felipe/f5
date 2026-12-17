import { ServerShutdown } from "../shutdown.ts";
import {
  agentInvocation,
  readAgentProcessPolicy,
  trackAgentProcess,
} from "./AgentProcessPolicy.ts";
import { normalizeSupportedSlashCommands } from "./supportedSlashCommands.ts";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";

import type {
  ChatAttachment,
  ProviderApprovalDecision,
  RuntimeMode,
  ServerProviderSkill,
  ThreadId,
  WorkflowTurnExecutionProfile,
} from "@t3tools/contracts";
import {
  createOpencodeClient,
  type Agent,
  type FilePartInput,
  type OpencodeClient,
  type PermissionRuleset,
  type ProviderListResponse,
  type QuestionAnswer,
  type QuestionRequest,
} from "@opencode-ai/sdk/v2";
import {
  Cause,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate as P,
  Ref,
  Result,
  Schedule,
  Scope,
  ServiceMap,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { isWindowsCommandNotFound } from "../processRunner.ts";
import { collectStreamAsString } from "./providerSnapshot.ts";
import { NetService } from "@t3tools/shared/Net";
import { assertNever } from "@t3tools/shared/exhaustive";
import { resolveInvocation, resolveInvocationEffect } from "../spawn/resolveCommand.ts";

const OPENCODE_SERVER_READY_PREFIX = "opencode server listening";
const DEFAULT_OPENCODE_SERVER_TIMEOUT_MS = 5_000;
const DEFAULT_HOSTNAME = "127.0.0.1";

export function resolveOpenCodeInvocation(
  binaryPath: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  return resolveInvocation(binaryPath, args, environment);
}

export interface OpenCodeServerProcess {
  readonly url: string;
  readonly exitCode: Effect.Effect<number, never>;
  readonly serverPassword?: string;
  readonly serverUsername?: string;
}

export interface OpenCodeServerConnection {
  readonly url: string;
  readonly exitCode: Effect.Effect<number, never> | null;
  readonly external: boolean;
  readonly serverPassword?: string;
  readonly serverUsername?: string;
}

const OPENCODE_RUNTIME_ERROR_TAG = "OpenCodeRuntimeError";
export class OpenCodeRuntimeError extends Data.TaggedError(OPENCODE_RUNTIME_ERROR_TAG)<{
  readonly operation: string;
  readonly cause?: unknown;
  readonly detail: string;
  readonly reason?: "databaseLocked";
}> {
  static readonly is = (u: unknown): u is OpenCodeRuntimeError =>
    P.isTagged(u, OPENCODE_RUNTIME_ERROR_TAG);
}

export function openCodeRuntimeErrorDetail(cause: unknown): string {
  if (OpenCodeRuntimeError.is(cause)) return cause.detail;
  // Effect's TimeoutError can be constructed without a message, so `message`
  // is not guaranteed to be a string on every Error that reaches here.
  if (cause instanceof Error && typeof cause.message === "string" && cause.message.trim())
    return cause.message.trim();
  if (cause && typeof cause === "object") {
    // SDK v2 throws { response, request, error? } shapes — extract what's useful
    const anyCause = cause as Record<string, unknown>;
    const status = (anyCause.response as { status?: number } | undefined)?.status;
    const body = anyCause.error ?? anyCause.data ?? anyCause.body;
    try {
      return `status=${status ?? "?"} body=${JSON.stringify(body ?? cause)}`;
    } catch {
      /* fall through */
    }
  }
  return String(cause);
}

export const runOpenCodeSdk = <A>(
  operation: string,
  fn: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, OpenCodeRuntimeError> =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) =>
      new OpenCodeRuntimeError({ operation, detail: openCodeRuntimeErrorDetail(cause), cause }),
  }).pipe(Effect.withSpan(`opencode.${operation}`));

export interface OpenCodeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface OpenCodeInventory {
  readonly providerList: ProviderListResponse;
  readonly agents: ReadonlyArray<Agent>;
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
}

export interface ParsedOpenCodeModelSlug {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeRuntimeShape {
  /**
   * Spawns a local OpenCode server process. Its lifetime is bound to the caller's
   * `Scope.Scope` — the child is killed automatically when that scope closes.
   * Consumers that want a long-lived server must create and hold a scope explicitly
   * (see {@link Scope.make}) and close it when done.
   */
  readonly startOpenCodeServerProcess: (input: {
    readonly agentThreadId?: ThreadId;
    readonly binaryPath: string;
    readonly serverPassword?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
  }) => Effect.Effect<OpenCodeServerProcess, OpenCodeRuntimeError, Scope.Scope>;
  /**
   * Returns a handle to either an externally-managed OpenCode server (when
   * `serverUrl` is provided — no lifetime is attached to the caller's scope) or a
   * freshly spawned local server whose lifetime is bound to the caller's scope.
   */
  readonly connectToOpenCodeServer: (input: {
    readonly agentThreadId?: ThreadId;
    readonly binaryPath: string;
    readonly serverUrl?: string | null;
    readonly serverPassword?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly port?: number;
    readonly hostname?: string;
    readonly timeoutMs?: number;
  }) => Effect.Effect<OpenCodeServerConnection, OpenCodeRuntimeError, Scope.Scope>;
  readonly runOpenCodeCommand: (input: {
    readonly binaryPath: string;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs?: number;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<OpenCodeCommandResult, OpenCodeRuntimeError>;
  readonly createOpenCodeSdkClient: (input: {
    readonly baseUrl: string;
    readonly directory: string;
    readonly serverPassword?: string;
    readonly serverUsername?: string;
    /** Cancels every SDK fetch when this owned server/session disappears. */
    readonly signal?: AbortSignal;
  }) => OpencodeClient;
  readonly loadOpenCodeInventory: (
    client: OpencodeClient,
  ) => Effect.Effect<OpenCodeInventory, OpenCodeRuntimeError>;
}

function parseServerUrlFromOutput(output: string): string | null {
  for (const line of output.split("\n")) {
    if (!line.startsWith(OPENCODE_SERVER_READY_PREFIX)) {
      continue;
    }
    const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
    return match?.[1] ?? null;
  }
  return null;
}

export function parseOpenCodeModelSlug(
  slug: string | null | undefined,
): ParsedOpenCodeModelSlug | null {
  if (typeof slug !== "string") {
    return null;
  }

  const trimmed = slug.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return null;
  }

  return {
    providerID: trimmed.slice(0, separator),
    modelID: trimmed.slice(separator + 1),
  };
}

export function openCodeQuestionId(
  index: number,
  question: QuestionRequest["questions"][number],
): string {
  const header = question.header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  return header.length > 0 ? `question-${index}-${header}` : `question-${index}`;
}

export function toOpenCodeFileParts(input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
}): Array<FilePartInput> {
  const parts: Array<FilePartInput> = [];

  for (const attachment of input.attachments ?? []) {
    switch (attachment.type) {
      case "file":
      case "image": {
        // OpenCode inlines only text/plain itself. Other text types (HTML, Markdown, CSV)
        // reach the model API as raw file parts, which Anthropic and OpenAI reject, so they
        // ride only as the file path in the attachment context.
        const mimeType = attachment.mimeType.trim().toLowerCase();
        if (
          attachment.type === "file" &&
          mimeType !== "text/plain" &&
          mimeType !== "application/pdf"
        )
          continue;
        const attachmentPath = input.resolveAttachmentPath(attachment);
        if (!attachmentPath) {
          continue;
        }

        parts.push({
          type: "file",
          mime: attachment.mimeType,
          filename: attachment.name,
          url: pathToFileURL(attachmentPath).href,
        });
        break;
      }
      default:
        throw new Error(
          `Unsupported OpenCode attachment type '${String((attachment as { type?: unknown }).type)}'.`,
        );
    }
  }

  return parts;
}

export function buildOpenCodePermissionRules(runtimeMode: RuntimeMode): PermissionRuleset {
  switch (runtimeMode) {
    case "full-access":
      return [{ permission: "*", pattern: "*", action: "allow" }];
    case "approval-required":
      return [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "bash", pattern: "*", action: "ask" },
        { permission: "edit", pattern: "*", action: "ask" },
        { permission: "webfetch", pattern: "*", action: "ask" },
        { permission: "websearch", pattern: "*", action: "ask" },
        { permission: "codesearch", pattern: "*", action: "ask" },
        { permission: "external_directory", pattern: "*", action: "ask" },
        { permission: "doom_loop", pattern: "*", action: "ask" },
        { permission: "question", pattern: "*", action: "allow" },
        { permission: "todowrite", pattern: "*", action: "allow" },
        { permission: "todoread", pattern: "*", action: "allow" },
      ];
    case "auto-accept-edits":
      return [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "bash", pattern: "*", action: "ask" },
        { permission: "edit", pattern: "*", action: "allow" },
        { permission: "webfetch", pattern: "*", action: "ask" },
        { permission: "websearch", pattern: "*", action: "ask" },
        { permission: "codesearch", pattern: "*", action: "ask" },
        { permission: "external_directory", pattern: "*", action: "ask" },
        { permission: "doom_loop", pattern: "*", action: "ask" },
        { permission: "question", pattern: "*", action: "allow" },
        { permission: "todowrite", pattern: "*", action: "allow" },
        { permission: "todoread", pattern: "*", action: "allow" },
      ];
    case "auto":
      throw new Error("OpenCode does not support AI-reviewed approvals.");
    default:
      return assertNever(runtimeMode, "OpenCode runtime mode");
  }
}

export function buildOpenCodeWorkflowPermissionRules(
  profile: WorkflowTurnExecutionProfile,
): PermissionRuleset {
  return [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "read", pattern: "*", action: "allow" },
    {
      permission: "question",
      pattern: "*",
      action: profile === "attended-readonly" ? "allow" : "deny",
    },
    { permission: "bash", pattern: "*", action: "deny" },
    { permission: "edit", pattern: "*", action: "deny" },
  ];
}

type PermissionRule = PermissionRuleset[number];

function permissionRuleEquals(left: PermissionRule, right: PermissionRule): boolean {
  return (
    left.permission === right.permission &&
    left.pattern === right.pattern &&
    left.action === right.action
  );
}

export function permissionRulesetEquals(
  left: PermissionRuleset,
  right: PermissionRuleset,
): boolean {
  return (
    left.length === right.length &&
    left.every((rule, index) => permissionRuleEquals(rule, right[index]!))
  );
}

let f5OwnedPermissionRules: PermissionRuleset | undefined;

/** Every rule F5 can write into a session, across runtime modes and workflow profiles. */
function getF5OwnedPermissionRules(): PermissionRuleset {
  f5OwnedPermissionRules ??= [
    ...(["approval-required", "auto-accept-edits", "full-access"] as const).flatMap((mode) =>
      buildOpenCodePermissionRules(mode),
    ),
    ...(["attended-readonly", "unattended-readonly"] as const).flatMap((profile) =>
      buildOpenCodeWorkflowPermissionRules(profile),
    ),
  ];
  return f5OwnedPermissionRules;
}

/**
 * OpenCode copies parent rules into a subagent session only when it creates it, so a
 * resumed subagent keeps the rules of the mode it started in. Rebuild its rules from
 * the parent's current rules and keep only the child's own (agent) restrictions, which
 * stay last so they still win. Any rule F5 can write counts as inherited.
 */
export function buildOpenCodeChildPermissionRules(
  parentRules: PermissionRuleset,
  childRules: PermissionRuleset,
): PermissionRuleset {
  const owned = getF5OwnedPermissionRules();
  return [
    ...parentRules,
    ...childRules.filter(
      (rule) => !owned.some((ownedRule) => permissionRuleEquals(rule, ownedRule)),
    ),
  ];
}

export function toOpenCodePermissionReply(
  decision: ProviderApprovalDecision,
): "once" | "always" | "reject" {
  switch (decision) {
    case "accept":
      return "once";
    case "acceptForSession":
      return "always";
    case "decline":
    case "cancel":
    default:
      return "reject";
  }
}

export function toOpenCodeQuestionAnswers(
  request: QuestionRequest,
  answers: Record<string, unknown>,
): Array<QuestionAnswer> {
  return request.questions.map((question, index) => {
    const raw =
      answers[openCodeQuestionId(index, question)] ??
      answers[question.header] ??
      answers[question.question];
    if (Array.isArray(raw)) {
      return raw.filter((value): value is string => typeof value === "string");
    }
    if (typeof raw === "string") {
      return raw.trim().length > 0 ? [raw] : [];
    }
    return [];
  });
}

function ensureRuntimeError(
  operation: OpenCodeRuntimeError["operation"],
  detail: string,
  cause: unknown,
): OpenCodeRuntimeError {
  return OpenCodeRuntimeError.is(cause)
    ? cause
    : new OpenCodeRuntimeError({ operation, detail, cause });
}

/** Workspace skills are read over HTTP; the CLI can truncate inventories at a pipe buffer. */
export const loadOpenCodeSkills = (
  client: OpencodeClient,
): Effect.Effect<ReadonlyArray<ServerProviderSkill>, OpenCodeRuntimeError> =>
  runOpenCodeSdk("app.skills", (signal) => client.app.skills(undefined, { signal })).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      onTimeout: () =>
        Effect.fail(
          new OpenCodeRuntimeError({
            operation: "app.skills",
            detail: "OpenCode skill discovery timed out.",
          }),
        ),
    }),
    Effect.map((response) =>
      (response.data ?? []).flatMap((skill) => {
        const name = skill.name.trim();
        const path = skill.location.trim();
        return name && path
          ? [
              {
                name,
                path,
                enabled: true,
                ...(skill.description.trim() ? { description: skill.description.trim() } : {}),
              },
            ]
          : [];
      }),
    ),
  );

export const loadOpenCodeCommands = (client: OpencodeClient) =>
  runOpenCodeSdk("command.list", (signal) => client.command.list(undefined, { signal })).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      onTimeout: () =>
        Effect.fail(
          new OpenCodeRuntimeError({
            operation: "command.list",
            detail: "OpenCode command discovery timed out.",
          }),
        ),
    }),
    Effect.map((response) =>
      normalizeSupportedSlashCommands(
        (response.data ?? []).map((command) => ({
          name: command.name,
          description: command.description ?? `Run ${command.name}`,
        })),
      ),
    ),
  );

const makeOpenCodeRuntime = Effect.gen(function* () {
  const processPriority = yield* readAgentProcessPolicy;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const netService = yield* NetService;

  const runOpenCodeCommand: OpenCodeRuntimeShape["runOpenCodeCommand"] = (input) =>
    Effect.gen(function* () {
      const environment = input.environment ?? process.env;
      const invocation = yield* resolveInvocationEffect(input.binaryPath, input.args, environment);
      const child = yield* spawner.spawn(
        ChildProcess.make(invocation.file, [...invocation.args], {
          env: environment,
        }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [collectStreamAsString(child.stdout), collectStreamAsString(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      const exitCode = Number(code);
      if (isWindowsCommandNotFound(exitCode, stderr)) {
        return yield* new OpenCodeRuntimeError({
          operation: "runOpenCodeCommand",
          detail: `spawn ${input.binaryPath} ENOENT`,
        });
      }
      return {
        stdout,
        stderr,
        code: exitCode,
      } satisfies OpenCodeCommandResult;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: input.timeoutMs ?? 10_000,
        onTimeout: () =>
          Effect.fail(
            new OpenCodeRuntimeError({
              operation: "runOpenCodeCommand",
              detail: "OpenCode command timed out.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        ensureRuntimeError(
          "runOpenCodeCommand",
          `Failed to execute '${input.binaryPath} ${input.args.join(" ")}': ${openCodeRuntimeErrorDetail(cause)}`,
          cause,
        ),
      ),
    );

  const startServerAttempt: OpenCodeRuntimeShape["startOpenCodeServerProcess"] = (input) =>
    Effect.gen(function* () {
      // Bind this server's lifetime to the caller's scope. When the caller's
      // scope closes, the spawned child is killed and all associated fibers
      // are interrupted automatically — no `close()` method needed.
      const runtimeScope = yield* Scope.Scope;

      const hostname = input.hostname ?? DEFAULT_HOSTNAME;
      const port =
        input.port ??
        (yield* netService.findAvailablePort(0).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `Failed to find available port: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          ),
        ));
      const timeoutMs = input.timeoutMs ?? DEFAULT_OPENCODE_SERVER_TIMEOUT_MS;
      const args = ["serve", `--hostname=${hostname}`, `--port=${port}`];
      const inheritedEnvironment = input.environment ?? process.env;
      const serverPassword =
        input.serverPassword ||
        inheritedEnvironment.OPENCODE_SERVER_PASSWORD ||
        randomBytes(32).toString("base64url");
      const environment = {
        ...inheritedEnvironment,
        OPENCODE_CONFIG_CONTENT: inheritedEnvironment.OPENCODE_CONFIG_CONTENT ?? "{}",
        OPENCODE_SERVER_PASSWORD: serverPassword,
      };
      const resolved = yield* resolveInvocationEffect(input.binaryPath, args, environment).pipe(
        Effect.mapError((cause) =>
          ensureRuntimeError(
            "startOpenCodeServerProcess",
            `Failed to resolve OpenCode CLI '${input.binaryPath}': ${openCodeRuntimeErrorDetail(cause)}`,
            cause,
          ),
        ),
      );

      const policy = processPriority();
      const invocation = input.agentThreadId ? agentInvocation(resolved, policy) : resolved;
      const spawnedAt = Date.now();
      const child = yield* spawner
        .spawn(
          ChildProcess.make(invocation.file, [...invocation.args], {
            detached: process.platform !== "win32",
            env: environment,
          }),
        )
        .pipe(
          Effect.tap((handle) =>
            input.agentThreadId
              ? trackAgentProcess(
                  handle,
                  { kind: "agent", threadId: input.agentThreadId, label: "OpenCode" },
                  policy,
                  spawnedAt,
                )
              : Effect.void,
          ),
          Effect.provideService(Scope.Scope, runtimeScope),
          Effect.mapError(
            (cause) =>
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                detail: `Failed to spawn OpenCode server process: ${openCodeRuntimeErrorDetail(cause)}`,
                cause,
              }),
          ),
        );

      const killOpenCodeProcessGroup = (signal: NodeJS.Signals) =>
        process.platform === "win32"
          ? Effect.suspend(() =>
              child
                .kill({
                  killSignal: signal,
                  forceKillAfter: Math.max(
                    1,
                    Math.min(1_000, (shutdown?.deadline ?? Date.now() + 1_000) - Date.now() - 50),
                  ),
                })
                .pipe(Effect.asVoid),
            )
          : Effect.sync(() => {
              try {
                process.kill(-Number(child.pid), signal);
              } catch {
                // The direct child may already have exited after starting the
                // server; the process group kill is best-effort cleanup for
                // any serve process left in that group.
              }
            });
      const shutdown = Option.getOrUndefined(yield* Effect.serviceOption(ServerShutdown));
      const terminateChild = killOpenCodeProcessGroup("SIGTERM").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.sleep(
              Math.min(
                1_000,
                Math.max(0, (shutdown?.deadline ?? Date.now() + 1_000) - Date.now() - 50),
              ),
            ),
          ),
        ),
        Effect.andThen(killOpenCodeProcessGroup("SIGKILL")),
        Effect.ignore,
      );
      yield* Scope.addFinalizer(runtimeScope, terminateChild);

      const stdoutRef = yield* Ref.make("");
      const stderrRef = yield* Ref.make("");
      const readyDeferred = yield* Deferred.make<string, OpenCodeRuntimeError>();

      const setReadyFromStdoutChunk = (chunk: string) =>
        Ref.updateAndGet(stdoutRef, (stdout) => `${stdout}${chunk}`.slice(-64 * 1024)).pipe(
          Effect.flatMap((nextStdout) => {
            const parsed = parseServerUrlFromOutput(nextStdout);
            return parsed
              ? Deferred.succeed(readyDeferred, parsed).pipe(Effect.ignore)
              : Effect.void;
          }),
        );

      const stdoutFiber = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach(setReadyFromStdoutChunk),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );
      const stderrFiber = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Ref.update(stderrRef, (stderr) => `${stderr}${chunk}`.slice(-64 * 1024)),
        ),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const exitFiber = yield* child.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.gen(function* () {
            // Descendants can hold inherited pipes open after the direct child exits.
            const drained = yield* Fiber.joinAll([stdoutFiber, stderrFiber]).pipe(
              Effect.timeoutOption("500 millis"),
            );
            if (Option.isNone(drained)) {
              yield* Fiber.interruptAll([stdoutFiber, stderrFiber]);
            }
            const stdout = (yield* Ref.get(stdoutRef)).replaceAll(serverPassword, "[REDACTED]");
            const stderr = (yield* Ref.get(stderrRef)).replaceAll(serverPassword, "[REDACTED]");
            const exitCode = Number(code);
            yield* Deferred.fail(
              readyDeferred,
              new OpenCodeRuntimeError({
                operation: "startOpenCodeServerProcess",
                ...(/SQLITE_BUSY|database is locked/i.test(stderr)
                  ? { reason: "databaseLocked" as const }
                  : {}),
                detail: [
                  `OpenCode server exited before startup completed (code: ${String(exitCode)}).`,
                  stdout.trim() ? `stdout:\n${stdout.trim()}` : null,
                  stderr.trim() ? `stderr:\n${stderr.trim()}` : null,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
                cause: { exitCode, stdout, stderr },
              }),
            ).pipe(Effect.ignore);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(runtimeScope),
      );

      const readyExit = yield* Effect.exit(
        Deferred.await(readyDeferred).pipe(Effect.timeoutOption(timeoutMs)),
      );

      if (Exit.isFailure(readyExit)) {
        yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
        const squashed = Cause.squash(readyExit.cause);
        return yield* ensureRuntimeError(
          "startOpenCodeServerProcess",
          `Failed while waiting for OpenCode server startup: ${openCodeRuntimeErrorDetail(squashed)}`,
          squashed,
        );
      }

      const readyOption = readyExit.value;
      if (Option.isNone(readyOption)) {
        yield* Fiber.interrupt(stdoutFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(stderrFiber).pipe(Effect.ignore);
        yield* Fiber.interrupt(exitFiber).pipe(Effect.ignore);
        return yield* new OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: `Timed out waiting for OpenCode server start after ${timeoutMs}ms.`,
        });
      }

      return {
        url: readyOption.value,
        serverPassword,
        ...(inheritedEnvironment.OPENCODE_SERVER_USERNAME
          ? { serverUsername: inheritedEnvironment.OPENCODE_SERVER_USERNAME }
          : {}),
        exitCode: child.exitCode.pipe(
          Effect.map(Number),
          Effect.orElseSucceed(() => 0),
        ),
      } satisfies OpenCodeServerProcess;
    });

  const startOpenCodeServerProcess: OpenCodeRuntimeShape["startOpenCodeServerProcess"] = (input) =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.Scope;
      const attempt = Effect.gen(function* () {
        const attemptScope = yield* Scope.fork(ownerScope);
        return yield* startServerAttempt(input).pipe(
          Effect.provideService(Scope.Scope, attemptScope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void,
          ),
        );
      });
      // Instances share opencode.db; only database locks benefit from another launch.
      return yield* attempt.pipe(
        Effect.retry({
          times: 3,
          schedule: Schedule.spaced("250 millis"),
          while: (error) => error.reason === "databaseLocked",
        }),
      );
    });

  const connectToOpenCodeServer: OpenCodeRuntimeShape["connectToOpenCodeServer"] = (input) => {
    const serverUrl = input.serverUrl?.trim();
    if (serverUrl) {
      // We don't own externally-configured servers — no scope interaction.
      return Effect.succeed({
        url: serverUrl,
        exitCode: null,
        external: true,
        ...(input.serverPassword ? { serverPassword: input.serverPassword } : {}),
      });
    }

    return startOpenCodeServerProcess({
      binaryPath: input.binaryPath,
      ...(input.agentThreadId ? { agentThreadId: input.agentThreadId } : {}),
      ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    }).pipe(
      Effect.map((server) => ({
        ...server,
        external: false,
      })),
    );
  };

  const createOpenCodeSdkClient: OpenCodeRuntimeShape["createOpenCodeSdkClient"] = (input) =>
    createOpencodeClient({
      baseUrl: input.baseUrl,
      directory: input.directory,
      ...(input.signal
        ? {
            fetch: Object.assign(
              (request: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
                const source =
                  request instanceof Request
                    ? new Request(request, init)
                    : new Request(String(request), init);
                // Hand the signal to fetch itself. A Request built around it follows the signal
                // only weakly, so a garbage collection mid-request would drop the abort.
                return fetch(source, { signal: AbortSignal.any([source.signal, input.signal!]) });
              },
              { preconnect: fetch.preconnect },
            ),
          }
        : {}),
      ...(input.serverPassword
        ? {
            headers: {
              Authorization: `Basic ${Buffer.from(`${input.serverUsername ?? "opencode"}:${input.serverPassword}`, "utf8").toString("base64")}`,
            },
          }
        : {}),
      throwOnError: true,
    });

  const loadProviders = (client: OpencodeClient) =>
    runOpenCodeSdk("provider.list", () => client.provider.list()).pipe(
      Effect.filterMapOrFail(
        (list) =>
          list.data
            ? Result.succeed(list.data)
            : Result.fail(
                new OpenCodeRuntimeError({
                  operation: "provider.list",
                  detail: "OpenCode provider list was empty.",
                }),
              ),
        (result) => result,
      ),
    );

  const loadAgents = (client: OpencodeClient) =>
    runOpenCodeSdk("app.agents", () => client.app.agents()).pipe(
      Effect.map((result) => result.data ?? []),
    );

  const loadOpenCodeInventory: OpenCodeRuntimeShape["loadOpenCodeInventory"] = (client) =>
    Effect.all(
      [
        loadProviders(client),
        loadAgents(client),
        loadOpenCodeSkills(client).pipe(Effect.orElseSucceed(() => [])),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([providerList, agents, skills]) => ({ providerList, agents, skills })));

  return {
    startOpenCodeServerProcess,
    connectToOpenCodeServer,
    runOpenCodeCommand,
    createOpenCodeSdkClient,
    loadOpenCodeInventory,
  } satisfies OpenCodeRuntimeShape;
});

export class OpenCodeRuntime extends ServiceMap.Service<OpenCodeRuntime, OpenCodeRuntimeShape>()(
  "t3/provider/opencodeRuntime",
) {}

export const OpenCodeRuntimeLive = Layer.effect(OpenCodeRuntime, makeOpenCodeRuntime).pipe(
  Layer.provide(NetService.layer),
);
