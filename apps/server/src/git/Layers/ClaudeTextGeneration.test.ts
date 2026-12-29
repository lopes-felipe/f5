import { readFileSync } from "node:fs";
import { delimiter } from "node:path";
import { writeCliScript } from "../../testUtils/cli.ts";
import { awaitProcessExit, awaitStalledCli, stalledCliSource } from "../../testUtils/stalledCli.ts";
import { ClaudeSettings, ProviderInstanceId, UpstreamTriageBatchResult } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Layer, Path, Schema } from "effect";
import { TestClock } from "effect/testing";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vitest";

import { ServerConfig } from "../../config.ts";
import { type TextGenerationShape } from "../Services/TextGeneration.ts";
import { sanitizeThreadTitle } from "../Utils.ts";
import { claudeErrorResult, makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";

const ClaudeTextGenerationTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function makeFakeClaudeBinary(dir: string, stalled: boolean, rejectsNoSessionPersistence = false) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const binDir = path.join(dir, "bin");
    const pidPath = path.join(dir, "claude.pid");
    if (stalled) {
      const claudePath = writeCliScript(path.join(binDir, "claude"), stalledCliSource(pidPath));
      return { binDir, claudePath, pidPath };
    }
    const claudePath = writeCliScript(
      path.join(binDir, "claude"),
      `
const fs = require("node:fs");
const env = process.env;
const argv = process.argv.slice(2);
const args = argv.join(" ");
if (${rejectsNoSessionPersistence}) {
  if (argv.includes("--no-session-persistence")) {
    console.error("error: unknown option '--no-session-persistence'");
    process.exit(1);
  }
} else if (!argv.includes("--no-session-persistence")) {
  throw new Error("metadata session persistence enabled");
}
const value = (flag) => argv[argv.indexOf(flag) + 1];
if (!argv.includes("--tools") || value("--tools") !== "" || !argv.includes("--disable-slash-commands") || !argv.includes("--strict-mcp-config") || value("--permission-mode") !== "dontAsk" || argv.includes("--dangerously-skip-permissions")) throw new Error("unsafe metadata capabilities");
if (JSON.parse(value("--settings")).disableAllHooks !== true) throw new Error("hooks enabled");
if (!require("node:path").basename(process.cwd()).startsWith("f5-claude-metadata-")) throw new Error("metadata cwd not isolated");
const input = fs.readFileSync(0, "utf8");
fs.writeFileSync(require("node:path").join(__dirname, "last-cwd"), process.cwd());
function fail(message, code) { console.error(message); process.exit(code); }
if (input.startsWith("Ultrathink:\\nUltrathink:")) fail("duplicated effort prefix", 6);
if (env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN && !args.includes(env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN)) fail("args missing expected content", 2);
if (env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN && JSON.parse(env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN).some(value => args.includes(value))) fail("args contained forbidden content", 3);
if (env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN && !input.includes(env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN)) fail("stdin missing expected content", 4);
if (env.T3_FAKE_CLAUDE_HOME_MUST_BE && env.HOME !== env.T3_FAKE_CLAUDE_HOME_MUST_BE) fail("HOME was " + env.HOME, 5);
if (env.CLAUDE_CODE_ENTRYPOINT !== "instance-entrypoint") fail("entrypoint was " + env.CLAUDE_CODE_ENTRYPOINT, 7);
if (env.T3_FAKE_CLAUDE_STDERR) console.error(env.T3_FAKE_CLAUDE_STDERR);
process.stdout.write(env.T3_FAKE_CLAUDE_OUTPUT ?? "");
process.exitCode = Number(env.T3_FAKE_CLAUDE_EXIT_CODE ?? 0);
`,
    );
    return { binDir, claudePath, pidPath };
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    argsMustNotContain?: string | ReadonlyArray<string>;
    stdinMustContain?: string;
    homeMustBe?: string;
    claudeConfig?: Partial<ClaudeSettings>;
    relativeBinary?: boolean;
    stalled?: boolean;
    resolveCapabilities?: Parameters<typeof makeClaudeTextGeneration>[2];
  },
  effectFn: (
    textGeneration: TextGenerationShape,
    cwdRecord: string,
    pidPath: string,
  ) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const { binDir, claudePath, pidPath } = yield* makeFakeClaudeBinary(
      tempDir,
      input.stalled === true,
      input.rejectsNoSessionPersistence,
    );
    const previousPath = process.env.PATH;
    const previousOutput = process.env.T3_FAKE_CLAUDE_OUTPUT;
    const previousExitCode = process.env.T3_FAKE_CLAUDE_EXIT_CODE;
    const previousStderr = process.env.T3_FAKE_CLAUDE_STDERR;
    const previousArgsMustContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
    const previousArgsMustNotContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
    const previousStdinMustContain = process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
    const previousHomeMustBe = process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;
        process.env.T3_FAKE_CLAUDE_OUTPUT = input.output;

        if (input.exitCode !== undefined) {
          process.env.T3_FAKE_CLAUDE_EXIT_CODE = String(input.exitCode);
        } else {
          delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
        }

        if (input.stderr !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDERR = input.stderr;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDERR;
        }

        if (input.argsMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = input.argsMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
        }

        if (input.argsMustNotContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = JSON.stringify(
            typeof input.argsMustNotContain === "string"
              ? [input.argsMustNotContain]
              : input.argsMustNotContain,
          );
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
        }

        if (input.stdinMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = input.stdinMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
        }

        if (input.homeMustBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_HOME_MUST_BE = input.homeMustBe;
        } else {
          delete process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;
        }
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = previousPath;

          if (previousOutput === undefined) {
            delete process.env.T3_FAKE_CLAUDE_OUTPUT;
          } else {
            process.env.T3_FAKE_CLAUDE_OUTPUT = previousOutput;
          }

          if (previousExitCode === undefined) {
            delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
          } else {
            process.env.T3_FAKE_CLAUDE_EXIT_CODE = previousExitCode;
          }

          if (previousStderr === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDERR;
          } else {
            process.env.T3_FAKE_CLAUDE_STDERR = previousStderr;
          }

          if (previousArgsMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = previousArgsMustContain;
          }

          if (previousArgsMustNotContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = previousArgsMustNotContain;
          }

          if (previousStdinMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = previousStdinMustContain;
          }

          if (previousHomeMustBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_HOME_MUST_BE = previousHomeMustBe;
          }
        }),
    );

    const path = yield* Path.Path;
    const config = Schema.decodeSync(ClaudeSettings)({
      binaryPath: input.relativeBinary ? path.relative(process.cwd(), claudePath) : claudePath,
      ...input.claudeConfig,
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      {
        ...process.env,
        F5_PROFILE_ISOLATED: "0",
        CLAUDE_CODE_ENTRYPOINT: "instance-entrypoint",
      },
      input.resolveCapabilities,
    );
    return yield* effectFn(textGeneration, path.join(binDir, "last-cwd"), pidPath);
  }).pipe(Effect.scoped);
}

it.layer(ClaudeTextGenerationTestLayer)("ClaudeTextGenerationLive", (it) => {
  it.effect("kills a CLI that ignores SIGTERM when the request times out", () =>
    withFakeClaudeEnv({ output: "", stalled: true }, (textGeneration, _cwdRecord, pidPath) =>
      Effect.gen(function* () {
        const fiber = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          })
          .pipe(Effect.flip, Effect.forkScoped);
        const pid = yield* awaitStalledCli(pidPath);

        yield* TestClock.adjust("180 seconds");
        yield* awaitProcessExit(pid, TestClock.adjust("100 millis"));
        expect((yield* Fiber.join(fiber)).detail).toBe("Claude CLI request timed out.");
      }),
    ),
  );

  for (const effort of ["high", "xhigh", "ultrathink"] as const) {
    for (const prefixed of [false, true]) {
      it.effect(`forwards Fable 5.2 ${effort} with prefixed=${prefixed}`, () =>
        withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: { ok: true } }),
            argsMustContain: `--model claude-fable-5-2${effort === "ultrathink" ? "" : ` --effort ${effort}`}`,
            argsMustNotContain: effort === "ultrathink" ? "--effort" : [],
            stdinMustContain: `${effort === "ultrathink" || prefixed ? "Ultrathink:\n" : ""}Return JSON`,
          },
          (generation) =>
            Effect.gen(function* () {
              const result = yield* generation.generateStructuredJson({
                cwd: process.cwd(),
                operation: "fable-smoke",
                prompt: `${prefixed ? "Ultrathink:\n" : ""}Return JSON`,
                outputSchema: Schema.Struct({ ok: Schema.Boolean }),
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("claudeAgent"),
                  "fable[200k]",
                  [
                    ...(effort === "high" ? [] : [{ id: "effort", value: effort }]),
                    { id: "contextWindow", value: "1m" },
                    { id: "fastMode", value: true },
                    { id: "thinking", value: false },
                  ],
                ),
              });
              expect(result).toEqual({ ok: true });
            }),
        ),
      );
    }
  }
  it.effect("forwards explicit SDK effort for an uncatalogued model", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { ok: true } }),
        argsMustContain: "--model custom-model --effort max",
      },
      (generation) =>
        generation.generateStructuredJson({
          cwd: process.cwd(),
          operation: "custom-effort",
          prompt: "Return JSON",
          outputSchema: Schema.Struct({ ok: Schema.Boolean }),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "custom-model",
            [{ id: "effort", value: "max" }],
          ),
        }),
    ),
  );

  for (const model of ["custom-model", "claude-opus-4-6", "claude-haiku-4-5"]) {
    it.effect(
      "resolves explicit effort with descriptor-free reported capabilities for " + model,
      () =>
        withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: { ok: true } }),
            argsMustContain:
              model === "claude-haiku-4-5"
                ? "--model " + model
                : "--model " + model + " --effort max",
            argsMustNotContain: model === "claude-haiku-4-5" ? "--effort" : [],
            resolveCapabilities: () =>
              Effect.succeed({ source: "reported", optionDescriptors: [] }),
          },
          (generation) =>
            generation.generateStructuredJson({
              cwd: process.cwd(),
              operation: "reported-effort",
              prompt: "Return JSON",
              outputSchema: Schema.Struct({ ok: Schema.Boolean }),
              modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), model, [
                { id: "effort", value: "max" },
              ]),
            }),
        ),
    );
  }

  it.effect("ignores unsupported Haiku ultrathink and preserves prompt whitespace", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { ok: true } }),
        argsMustContain: "--model claude-haiku-4-5",
        argsMustNotContain: "--effort",
        stdinMustContain: "  Return JSON  ",
      },
      (generation) =>
        generation.generateStructuredJson({
          cwd: process.cwd(),
          operation: "unsupported-effort",
          prompt: "  Return JSON  ",
          outputSchema: Schema.Struct({ ok: Schema.Boolean }),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-haiku-4-5",
            [{ id: "effort", value: "ultrathink" }],
          ),
        }),
    ),
  );
  it.effect("runs no-workspace triage with no tools, no MCP and a scoped temp cwd", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { groups: [] } }),
        // The fake CLI also rejects any call without empty tools, strict MCP and dontAsk.
        argsMustContain:
          "--tools  --disable-slash-commands --no-session-persistence --permission-mode dontAsk",
      },
      (generation, lastCwdPath) =>
        Effect.gen(function* () {
          const result = yield* generation.generateStructuredJson({
            cwd: process.cwd(),
            operation: "upstreamTriage",
            prompt: "Classify",
            outputSchema: UpstreamTriageBatchResult,
            modelSelection: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              "claude-haiku-4-5",
            ),
            isolation: "no-workspace",
          });
          expect(result).toEqual({ groups: [] });
          expect(readFileSync(lastCwdPath, "utf8")).not.toBe(process.cwd());
        }),
    ),
  );
  it.effect("forwards Claude thinking settings for Haiku without passing effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            subject: "Add important change",
            body: "",
          },
        }),
        argsMustContain: '--settings {"disableAllHooks":true,"alwaysThinkingEnabled":false}',
        argsMustNotContain: "--effort",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/claude-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-haiku-4-5", [
                { id: "thinking", value: false },
                { id: "effort", value: "high" },
              ]),
            },
          });

          expect(generated.subject).toBe("Add important change");
        }),
    ),
  );

  it.effect("forwards Claude fast mode and supported effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Improve orchestration flow",
            body: "Body",
          },
        }),
        argsMustContain: '--effort max --settings {"disableAllHooks":true,"fastMode":true}',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/claude-effect",
            commitSummary: "Improve orchestration",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              // Opus 4.8's built-in Fast Mode is deprecated; Opus 5 keeps it.
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5", [
                { id: "effort", value: "max" },
                { id: "fastMode", value: true },
              ]),
            },
          });

          expect(generated.title).toBe("Improve orchestration flow");
        }),
    ),
  );

  it.effect("forwards Claude Fable 5 effort and 1M context window", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Document Fable support",
            body: "Body",
          },
        }),
        argsMustContain: "--model claude-fable-5[1m] --effort max",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/claude-fable",
            commitSummary: "Add Fable",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-fable-5", [
                { id: "effort", value: "max" },
                { id: "contextWindow", value: "1m" },
              ]),
            },
          });

          expect(generated.title).toBe("Document Fable support");
        }),
    ),
  );

  it.effect("omits Claude Fable 5 CLI effort for prompt-injected ultrathink", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Document ultrathink prompt",
            body: "Body",
          },
        }),
        argsMustContain: "--model claude-fable-5",
        argsMustNotContain: "--effort",
        stdinMustContain: "Ultrathink:\n",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/claude-fable",
            commitSummary: "Add Fable",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-fable-5", [
                { id: "effort", value: "ultrathink" },
              ]),
            },
          });

          expect(generated.title).toBe("Document ultrathink prompt");
        }),
    ),
  );

  for (const fails of [false, true]) {
    it.effect(
      `cleans isolated workspace after ${fails ? "failure" : "success"} with a relative executable`,
      () =>
        withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: { title: "Title" } }),
            relativeBinary: true,
            exitCode: fails ? 1 : 0,
          },
          (generation, cwdRecord) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const result = yield* generation
                .generateThreadTitle({ cwd: process.cwd(), message: "Title" })
                .pipe(Effect.result);
              expect(result._tag).toBe(fails ? "Failure" : "Success");
              const isolatedCwd = yield* fs.readFileString(cwdRecord);
              expect(yield* fs.exists(isolatedCwd)).toBe(false);
            }),
        ),
    );
  }
  for (const output of [
    [],
    [{ type: "system", structured_output: { title: "Not a result" } }],
    [{ type: "result", structured_output: { title: 42 } }],
  ]) {
    it.effect(`rejects missing or malformed result: ${JSON.stringify(output)}`, () =>
      withFakeClaudeEnv({ output: JSON.stringify(output) }, (generation) =>
        Effect.gen(function* () {
          const result = yield* generation
            .generateThreadTitle({ cwd: process.cwd(), message: "Title" })
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
        }),
      ),
    );
  }

  for (const [name, output] of [
    ["JSON-wrapped titles", { structured_output: { title: '{"title":"Fix resume"}' } }],
    [
      "the final output when earlier results are present",
      {
        type: "result",
        earlier_results: [{ structured_output: { title: "Earlier turn" } }],
        structured_output: { title: "Fix resume" },
      },
    ],
    [
      "verbose result arrays",
      [
        { type: "system" },
        { type: "result", structured_output: { title: "Old title" } },
        { type: "result", structured_output: { title: "Fix resume" } },
      ],
    ],
  ] as const) {
    it.effect(`decodes ${name}`, () =>
      withFakeClaudeEnv({ output: JSON.stringify(output) }, (generation) =>
        Effect.gen(function* () {
          const result = yield* generation.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix resume",
          });
          expect(result.title).toBe("Fix resume");
        }),
      ),
    );
  }

  it.effect("retries without session persistence flag for older Claude versions", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        rejectsNoSessionPersistence: true,
      },
      (generation) =>
        Effect.gen(function* () {
          const result = yield* generation.generateThreadTitle({
            cwd: process.cwd(),
            message: "Investigate reconnect failures",
          });
          expect(result.title).toBe("Reconnect failures");
        }),
    ),
  );

  it.effect("does not retry a model error that names the session persistence flag", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          is_error: true,
          result: "error: unknown option '--no-session-persistence'",
        }),
        exitCode: 1,
      },
      (generation) =>
        Effect.gen(function* () {
          const error = yield* generation
            .generateThreadTitle({
              cwd: process.cwd(),
              message: "Investigate reconnect failures",
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("error: unknown option '--no-session-persistence'");
        }),
    ),
  );

  it.effect("generates thread titles through the Claude provider", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title:
              '  "Reconnect failures after restart because the session state does not recover"  ',
          },
        }),
        stdinMustContain: "You write concise thread titles for coding conversations.",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Please investigate reconnect failures after restarting the session.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          });

          expect(generated.title).toBe(
            sanitizeThreadTitle(
              '"Reconnect failures after restart because the session state does not recover"',
            ),
          );
        }),
    ),
  );

  it.effect("runs Claude text generation with the configured Claude HOME", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeHome = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          homeMustBe: claudeHome,
          claudeConfig: { homePath: claudeHome },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-sonnet-4-6",
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("falls back when Claude thread title normalization becomes whitespace-only", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: '  """   """  ',
          },
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          });

          expect(generated.title).toBe("New thread");
        }),
    ),
  );
});

it("reports the CLI's own error result instead of wrapper output", () => {
  expect(
    claudeErrorResult(
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "result", is_error: true, result: "API Error: 529 Overloaded" },
      ]),
    ),
  ).toBe("API Error: 529 Overloaded");
  expect(claudeErrorResult(JSON.stringify({ is_error: true, result: "  " }))).toBeUndefined();
  expect(claudeErrorResult("mise WARN not trusted")).toBeUndefined();
});
