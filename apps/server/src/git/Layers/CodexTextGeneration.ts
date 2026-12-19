import { randomUUID } from "node:crypto";
import { resolveCodexCommand } from "../../provider/codexExecutable.ts";

import { Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { resolveInvocationEffect } from "../../spawn/resolveCommand.ts";
import { terminateOnRelease } from "../../spawn/terminateOnRelease.ts";

import {
  type CodexSettings,
  type ModelCapabilities,
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  type ModelSelection,
} from "@t3tools/contracts";
import { sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { parseLaunchArgv } from "@t3tools/shared/cliArgs";
import {
  getModelSelectionStringOptionValue,
  resolveCodexReasoningEffortForModel,
  resolveModelCapabilities,
  resolveSupportedEffort,
} from "@t3tools/shared/model";
import { formatAttachmentMetadata } from "@t3tools/shared/attachmentMetadata";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { prependCodexCliTelemetryDisabledConfig } from "../../provider/codexCliConfig.ts";
import {
  CODEX_PLUGINS_DISABLED_CONFIG_ARGS,
  codexModelProviderConfigArgs,
  resolveCodexLaunchArgv,
} from "../../provider/codexLaunchArgs.ts";
import { buildProviderChildProcessEnv } from "../../providerProcessEnv.ts";
import { resolveCodexHome } from "../../os-jank.ts";
import { sanitizeThreadTitle } from "../../threadTitle.ts";
import { TextGenerationError } from "../Errors.ts";
import {
  buildBranchNamePrompt,
  toBranchNameGenerationResult,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  threadTitleInstructionRules,
  threadTitleLinkedContextSections,
} from "../Prompts.ts";
import {
  type BranchNameGenerationInput,
  type CommitMessageGenerationResult,
  type PrContentGenerationResult,
  type ThreadTitleGenerationResult,
  type TextGenerationShape,
  TextGeneration,
} from "../Services/TextGeneration.ts";
import { classifyCliFailureKind } from "../Utils.ts";

const DEFAULT_CODEX_REASONING_EFFORT = "low";
const CODEX_TIMEOUT_MS = 180_000;
const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;
const decodeCodexMcpServers = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
  ),
);

/**
 * The `--config` value that turns off each MCP server Codex would start.
 * `mcp_servers={}` merges into the user's servers rather than replacing them,
 * so each is named; quoting the name keeps one with a dot a single key.
 */
export function codexMcpServersOffConfig(names: ReadonlyArray<string>): string | null {
  return names.length === 0
    ? null
    : `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
}

export function resolveCodexTextGenerationReasoningEffort(
  model: string,
  modelSelection: ModelSelection | undefined,
  reasoningEffort?: string,
  reported?: ModelCapabilities | null,
): string | undefined {
  const requested =
    reasoningEffort ??
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
    DEFAULT_CODEX_REASONING_EFFORT;
  if (reported?.source === "reported") {
    const capabilities = resolveModelCapabilities("codex", model, reported);
    if (requested === "persistent") return capabilities.defaultEffort;
    return resolveSupportedEffort(capabilities, requested) ?? capabilities.defaultEffort;
  }
  return resolveCodexReasoningEffortForModel(model, requested);
}

const STRUCTURAL_JSON_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "items",
  "$ref",
  "anyOf",
  "oneOf",
  "allOf",
]);

/**
 * Effect emits each `.check(...)` as an `allOf` member (for example
 * `{ type: "integer", allOf: [{ minimum: 1 }] }`), which OpenAI strict
 * structured output rejects. Fold members that only add keyword constraints
 * into their parent; anything else is left for the API to judge.
 */
function foldKeywordAllOf(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(foldKeywordAllOf);
  if (typeof node !== "object" || node === null) return node;
  const folded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) folded[key] = foldKeywordAllOf(value);
  const members = folded.allOf;
  if (!Array.isArray(members)) return folded;
  const { allOf: _allOf, ...merged } = folded;
  for (const member of members) {
    if (typeof member !== "object" || member === null || Array.isArray(member)) return folded;
    for (const [key, value] of Object.entries(member)) {
      if (STRUCTURAL_JSON_SCHEMA_KEYS.has(key)) return folded;
      if (key in merged && JSON.stringify(merged[key]) !== JSON.stringify(value)) return folded;
      merged[key] = value;
    }
  }
  return merged;
}

export function toCodexOutputJsonSchema(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(schema);
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return foldKeywordAllOf({
      ...document.schema,
      $defs: document.definitions,
    });
  }
  return foldKeywordAllOf(document.schema);
}

function normalizeCodexError(
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (Schema.is(TextGenerationError)(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes("Command not found: codex") ||
      lower.includes("spawn codex") ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: "Codex CLI (`codex`) is required but not available on PATH.",
        kind: "unavailable",
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: `${fallback}: ${error.message}`,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}

function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const truncated = value.slice(0, maxChars);
  return `${truncated}\n\n[truncated]`;
}

function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  return withoutTrailingPeriod.slice(0, 72).trimEnd();
}

function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

export const makeCodexTextGeneration = (
  codexSettings?: Pick<CodexSettings, "binaryPath" | "homePath" | "launchArgs" | "modelProvider">,
  processEnvironment: NodeJS.ProcessEnv = process.env,
  resolveCapabilities?: (model: string) => Effect.Effect<ModelCapabilities | null | undefined>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serverConfig = yield* Effect.service(ServerConfig);

    type MaterializedImageAttachments = {
      readonly imagePaths: ReadonlyArray<string>;
    };

    const readStreamAsString = <E>(
      operation: string,
      stream: Stream.Stream<Uint8Array, E>,
    ): Effect.Effect<string, TextGenerationError> =>
      Effect.gen(function* () {
        let text = "";
        yield* Stream.runForEach(stream, (chunk) =>
          Effect.sync(() => {
            text += Buffer.from(chunk).toString("utf8");
          }),
        ).pipe(
          Effect.mapError((cause) =>
            normalizeCodexError(operation, cause, "Failed to collect process output"),
          ),
        );
        return text;
      });

    const tempDir = process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? "/tmp";

    const writeTempFile = (
      operation: string,
      prefix: string,
      content: string,
    ): Effect.Effect<string, TextGenerationError> => {
      const filePath = path.join(tempDir, `t3code-${prefix}-${process.pid}-${randomUUID()}.tmp`);
      return fileSystem.writeFileString(filePath, content).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Failed to write temp file at ${filePath}.`,
              cause,
            }),
        ),
        Effect.as(filePath),
      );
    };

    const safeUnlink = (filePath: string): Effect.Effect<void, never> =>
      fileSystem.remove(filePath).pipe(Effect.catch(() => Effect.void));

    const materializeImageAttachments = (
      _operation:
        | "generateCommitMessage"
        | "generatePrContent"
        | "generateBranchName"
        | "generateThreadTitle",
      attachments: BranchNameGenerationInput["attachments"],
    ): Effect.Effect<MaterializedImageAttachments, TextGenerationError> =>
      Effect.gen(function* () {
        if (!attachments || attachments.length === 0) {
          return { imagePaths: [] };
        }

        const imagePaths: string[] = [];
        for (const attachment of attachments) {
          if (attachment.type !== "image") {
            continue;
          }

          const resolvedPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          });
          if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
            continue;
          }
          const fileInfo = yield* fileSystem
            .stat(resolvedPath)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (!fileInfo || fileInfo.type !== "File") {
            continue;
          }
          imagePaths.push(resolvedPath);
        }
        return { imagePaths };
      });

    /**
     * The MCP servers Codex would start for this configuration, by name. Text
     * generation goes ahead with none listed if Codex cannot list them.
     */
    const listEnabledMcpServers = (input: {
      readonly binary: string;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
      readonly launchArgs: ReadonlyArray<string>;
    }): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        const invocation = yield* resolveInvocationEffect(
          input.binary,
          prependCodexCliTelemetryDisabledConfig([...input.launchArgs, "mcp", "list", "--json"], {
            managedCredentials: input.environment.F5_PROFILE_ISOLATED === "1",
          }),
          input.environment,
          { cwd: input.cwd },
        );
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(invocation.file, [...invocation.args], {
              cwd: input.cwd,
              env: input.environment,
            }),
          )
          .pipe(Effect.tap(terminateOnRelease), Effect.uninterruptible);
        const [stdout, exitCode] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
          { concurrency: "unbounded" },
        );
        if (Number(exitCode) !== 0) return yield* Effect.fail("exit" as const);
        const servers = yield* decodeCodexMcpServers(stdout);
        return servers.filter((server) => server.enabled).map((server) => server.name);
      }).pipe(
        Effect.scoped,
        Effect.timeoutOption(CODEX_MCP_LIST_TIMEOUT_MS),
        Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
        Effect.catch((cause) =>
          Effect.logWarning("codex mcp list failed; text generation keeps its MCP servers", {
            cause: String(cause),
          }).pipe(Effect.as<ReadonlyArray<string>>([])),
        ),
      );

    const runCodexJson = <S extends Schema.Top>({
      operation,
      cwd,
      prompt,
      outputSchemaJson,
      model,
      modelSelection,
      reasoningEffort,
      imagePaths = [],
      cleanupPaths = [],
    }: {
      operation: string;
      cwd: string;
      prompt: string;
      outputSchemaJson: S;
      imagePaths?: ReadonlyArray<string>;
      cleanupPaths?: ReadonlyArray<string>;
      model?: string;
      modelSelection?: ModelSelection;
      reasoningEffort?: string;
    }): Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]> =>
      Effect.gen(function* () {
        const selectedModel = modelSelection?.model ?? model ?? DEFAULT_GIT_TEXT_GENERATION_MODEL;
        const selectedReasoningEffort = resolveCodexTextGenerationReasoningEffort(
          selectedModel,
          modelSelection,
          reasoningEffort,
          resolveCapabilities ? yield* resolveCapabilities(selectedModel) : undefined,
        );
        const schemaPath = yield* writeTempFile(
          operation,
          "codex-schema",
          JSON.stringify(toCodexOutputJsonSchema(outputSchemaJson)),
        );
        const outputPath = yield* writeTempFile(operation, "codex-output", "");

        const runCodexCommand = Effect.gen(function* () {
          const codexHomePath = resolveCodexHome({ homePath: codexSettings?.homePath });
          const environment = buildProviderChildProcessEnv(
            processEnvironment,
            codexHomePath ? { CODEX_HOME: codexHomePath } : {},
          );
          const configuredLaunchArgs = parseLaunchArgv(codexSettings?.launchArgs);
          if (!configuredLaunchArgs.ok) {
            return yield* new TextGenerationError({
              operation,
              detail: `Invalid Codex launch arguments: ${configuredLaunchArgs.error}`,
            });
          }
          const launchArgs = yield* Effect.try({
            try: () =>
              resolveCodexLaunchArgv({
                providerLaunchArgs: configuredLaunchArgs.argv,
                environment,
              }),
            catch: (cause) =>
              new TextGenerationError({
                operation,
                detail:
                  cause instanceof Error
                    ? cause.message
                    : "Invalid Codex launch argument configuration.",
                cause,
              }),
          });
          if (launchArgs.dropped.length > 0) {
            yield* Effect.logWarning("ignored reserved Codex text-generation launch arguments", {
              dropped: launchArgs.dropped,
            });
          }
          const binary = yield* Effect.try({
            try: () => resolveCodexCommand(codexSettings?.binaryPath),
            catch: (cause) => normalizeCodexError(operation, cause, "Bundled Codex is unavailable"),
          });
          // Text generation never uses MCP tools. Each server the user's config
          // would start is turned off by name, after the user's launch args so
          // they cannot turn it back on.
          const mcpServersOff = codexMcpServersOffConfig(
            yield* listEnabledMcpServers({
              binary,
              cwd,
              environment,
              // `codex mcp` rejects --strict-config; the overrides still apply.
              launchArgs: [...CODEX_PLUGINS_DISABLED_CONFIG_ARGS, ...launchArgs.argv].filter(
                (arg) => arg !== "--strict-config",
              ),
            }),
          );
          const args = prependCodexCliTelemetryDisabledConfig(
            [
              // Text generation never uses plugins; skip plugin startup tasks
              // such as the marketplace auto-upgrade, which leaks clones when
              // the process ends before it finishes.
              ...CODEX_PLUGINS_DISABLED_CONFIG_ARGS,
              ...launchArgs.argv,
              ...codexModelProviderConfigArgs(codexSettings?.modelProvider),
              ...(mcpServersOff ? ["--config", mcpServersOff] : []),
              "exec",
              "--ephemeral",
              "--skip-git-repo-check",
              "-s",
              "read-only",
              "--model",
              selectedModel,
              ...(selectedReasoningEffort
                ? ["--config", `model_reasoning_effort="${selectedReasoningEffort}"`]
                : []),
              "--output-schema",
              schemaPath,
              "--output-last-message",
              outputPath,
              ...imagePaths.flatMap((imagePath) => ["--image", imagePath]),
              "-",
            ],
            { managedCredentials: environment.F5_PROFILE_ISOLATED === "1" },
          );
          const invocation = yield* resolveInvocationEffect(binary, args, environment, {
            cwd,
          }).pipe(
            Effect.mapError((cause) =>
              normalizeCodexError(operation, cause, "Failed to resolve Codex CLI process"),
            ),
          );
          const command = ChildProcess.make(invocation.file, [...invocation.args], {
            cwd,
            env: environment,
            stdin: {
              stream: Stream.make(new TextEncoder().encode(prompt)),
            },
          });

          const child = yield* commandSpawner.spawn(command).pipe(
            Effect.mapError((cause) =>
              normalizeCodexError(operation, cause, "Failed to spawn Codex CLI process"),
            ),
            Effect.tap(terminateOnRelease),
            Effect.uninterruptible,
          );

          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              readStreamAsString(operation, child.stdout),
              readStreamAsString(operation, child.stderr),
              child.exitCode.pipe(
                Effect.map((value) => Number(value)),
                Effect.mapError((cause) =>
                  normalizeCodexError(operation, cause, "Failed to read Codex CLI exit code"),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          );

          if (exitCode !== 0) {
            const stderrDetail = stderr.trim();
            const stdoutDetail = stdout.trim();
            const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
            return yield* new TextGenerationError({
              operation,
              detail:
                detail.length > 0
                  ? `Codex CLI command failed: ${detail}`
                  : `Codex CLI command failed with code ${exitCode}.`,
              kind: classifyCliFailureKind(detail),
            });
          }
        });

        const cleanup = Effect.all(
          [schemaPath, outputPath, ...cleanupPaths].map((filePath) => safeUnlink(filePath)),
          {
            concurrency: "unbounded",
          },
        ).pipe(Effect.asVoid);

        return yield* Effect.gen(function* () {
          yield* runCodexCommand.pipe(
            Effect.scoped,
            Effect.timeoutOption(CODEX_TIMEOUT_MS),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new TextGenerationError({
                      operation,
                      detail: "Codex CLI request timed out.",
                      kind: "timeout",
                    }),
                  ),
                onSome: () => Effect.void,
              }),
            ),
          );

          return yield* fileSystem.readFileString(outputPath).pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Failed to read Codex output file.",
                  cause,
                }),
            ),
            Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson))),
            Effect.catchTag("SchemaError", (cause) =>
              Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: "Codex returned invalid structured output.",
                  kind: "invalid-output",
                  cause,
                }),
              ),
            ),
          );
        }).pipe(Effect.ensuring(cleanup));
      });

    const generateCommitMessage: TextGenerationShape["generateCommitMessage"] = (input) => {
      const { prompt, outputSchema } = buildCommitMessagePrompt({
        repositoryContext: input.repositoryContext,
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        writingPreferences: input.writingPreferences,
      });

      return runCodexJson({
        operation: "generateCommitMessage",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        ...(input.model ? { model: input.model } : {}),
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      }).pipe(
        Effect.map(
          (generated) =>
            ({
              subject: sanitizeCommitSubject(generated.subject),
              body: generated.body.trim(),
              ...("branch" in generated && typeof generated.branch === "string"
                ? { branch: sanitizeFeatureBranchName(generated.branch) }
                : {}),
            }) satisfies CommitMessageGenerationResult,
        ),
      );
    };

    const generatePrContent: TextGenerationShape["generatePrContent"] = (input) => {
      const { prompt, outputSchema } = buildPrContentPrompt({
        repositoryContext: input.repositoryContext,
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        writingPreferences: input.writingPreferences,
      });

      return runCodexJson({
        operation: "generatePrContent",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        ...(input.model ? { model: input.model } : {}),
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      }).pipe(
        Effect.map(
          (generated) =>
            ({
              title: sanitizePrTitle(generated.title),
              body: generated.body.trim(),
            }) satisfies PrContentGenerationResult,
        ),
      );
    };

    const generateBranchName: TextGenerationShape["generateBranchName"] = (input) => {
      return Effect.gen(function* () {
        const { imagePaths } = yield* materializeImageAttachments(
          "generateBranchName",
          input.attachments,
        );
        const { prompt } = buildBranchNamePrompt({
          message: input.message,
          attachments: input.attachments,
          writingPreferences: input.writingPreferences,
        });

        const generated = yield* runCodexJson({
          operation: "generateBranchName",
          cwd: input.cwd,
          prompt,
          // Codex strict output schemas must require every property.
          outputSchemaJson: Schema.Struct({ type: Schema.String, branch: Schema.String }),
          imagePaths,
          ...(input.model ? { model: input.model } : {}),
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        });

        return toBranchNameGenerationResult(generated);
      });
    };

    const generateThreadTitle: TextGenerationShape["generateThreadTitle"] = (input) =>
      Effect.gen(function* () {
        const { imagePaths } = yield* materializeImageAttachments(
          "generateThreadTitle",
          input.attachments,
        );
        const attachmentLines = formatAttachmentMetadata(
          (input.attachments ?? []).map((attachment) => ({ attachment })),
        );

        const promptSections = [
          "You generate concise thread titles.",
          ...(input.previousTitle !== undefined
            ? [
                "The user requested a new title based on the current contents of this thread.",
                `The previous title was ${JSON.stringify(input.previousTitle)}.`,
                "Return a different title that represents the thread's current state.",
              ]
            : []),
          "Return a JSON object with keys: title, needsRefinement.",
          "Rules:",
          "- Title must be a short one-line thread title.",
          "- Prefer 2-6 words.",
          "- Set needsRefinement to true only when the user intent is too vague for a specific title.",
          "- Describe the user's requested task, not the assistant response.",
          "- No markdown.",
          "- No quotes.",
          "- No trailing punctuation.",
          "- Be specific, but do not copy the full prompt verbatim.",
          "- If images are attached, use them as primary context for visual or UI issues.",
          ...threadTitleInstructionRules(input.instructions).map((rule) => `- ${rule}`),
          "",
          input.previousTitle !== undefined ? "Thread contents:" : "User message:",
          limitSection(input.message, 8_000),
          ...threadTitleLinkedContextSections(input.linkedContext),
        ];
        if (attachmentLines.length > 0) {
          promptSections.push(
            "",
            "Attachment metadata:",
            limitSection(attachmentLines.join("\n"), 4_000),
          );
        }

        const generated = yield* runCodexJson({
          operation: "generateThreadTitle",
          cwd: input.cwd,
          prompt: promptSections.join("\n"),
          outputSchemaJson: Schema.Struct({
            title: Schema.String,
            needsRefinement: Schema.Boolean,
          }),
          ...(input.model ? { model: input.model } : {}),
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          imagePaths,
        });

        const title = sanitizeThreadTitle(generated.title);
        if (!title) {
          return yield* new TextGenerationError({
            operation: "generateThreadTitle",
            detail: "Codex returned an empty thread title.",
          });
        }

        return {
          title,
          ...(generated.needsRefinement !== undefined
            ? { needsRefinement: generated.needsRefinement }
            : {}),
        } satisfies ThreadTitleGenerationResult;
      });

    const generateStructuredJson: TextGenerationShape["generateStructuredJson"] = (input) =>
      // `exec -s read-only` can still read the filesystem.
      input.isolation === "no-workspace"
        ? Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Codex cannot run without workspace access.",
              kind: "unsupported",
            }),
          )
        : runCodexJson({
            operation: input.operation,
            cwd: input.cwd,
            prompt: input.prompt,
            outputSchemaJson: input.outputSchema,
            ...(input.model ? { model: input.model } : {}),
            ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          });

    return {
      generateCommitMessage,
      generatePrContent,
      generateBranchName,
      generateThreadTitle,
      generateStructuredJson,
    } satisfies TextGenerationShape;
  });

export const CodexTextGenerationLive = Layer.effect(TextGeneration, makeCodexTextGeneration());
