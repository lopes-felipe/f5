import { createReportedCodexModelCapabilities } from "@t3tools/shared/model";
import { delimiter } from "node:path";
import { writeCliCommand } from "../../testUtils/cli.ts";
import { awaitProcessExit, awaitStalledCli, stalledCliSource } from "../../testUtils/stalledCli.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, Path, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
// These process fixtures supply a fake CLI on PATH. Resolver behavior is covered
// separately; keep their structured-output and cancellation tests offline.
vi.mock("../../provider/codexExecutable.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../provider/codexExecutable.ts")>()),
  resolveCodexCommand: (binary?: string) => binary?.trim() || "codex",
}));

import { PositiveInt, ProviderInstanceId } from "@t3tools/contracts";

import { ServerConfig } from "../../config.ts";
import { ReviewGuideModelOutput } from "../../prHub/pullRequestReviewGuideNormalize.ts";
import {
  CodexTextGenerationLive,
  makeCodexTextGeneration,
  resolveCodexTextGenerationReasoningEffort,
  toCodexOutputJsonSchema,
} from "./CodexTextGeneration.ts";
import { TextGenerationError } from "../Errors.ts";
import { TextGeneration } from "../Services/TextGeneration.ts";

it("uses the model default for persistent one-shot generation", () => {
  const model = "gpt-6.3-astra";
  const caps = createReportedCodexModelCapabilities({
    model,
    supportedReasoningEfforts: [{ reasoningEffort: "persistent" }, { reasoningEffort: "low" }],
    defaultReasoningEffort: "low",
  });
  expect(resolveCodexTextGenerationReasoningEffort(model, undefined, "persistent", caps)).toBe(
    "low",
  );
});

const makeCodexTextGenerationTestLayer = (stateDir: string) =>
  CodexTextGenerationLive.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
    Layer.provideMerge(NodeServices.layer),
  );

function makeFakeCodexBinary(dir: string, stall?: FakeCodexStall) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const binDir = path.join(dir, "bin");
    writeCliCommand(
      path.join(binDir, "codex"),
      `
const fs = require("node:fs");
const env = process.env;
const args = process.argv.slice(2);
const isMcpList = args.includes("mcp") && args.includes("list");
${
  stall === undefined
    ? ""
    : `if (isMcpList === ${stall.command === "mcp list"}) {${stalledCliSource(stall.pidPath)}return;}`
}
if (isMcpList) {
  if (env.T3_FAKE_CODEX_MCP_LOG) fs.appendFileSync(env.T3_FAKE_CODEX_MCP_LOG, args.join(" ") + "\\n");
  process.stdout.write(env.T3_FAKE_CODEX_MCP_LIST ?? "[]");
  process.exit(0);
}
const input = fs.readFileSync(0, "utf8");
function fail(message, code) { console.error(message); process.exit(code); }
const schemaIndex = args.indexOf("--output-schema");
if (schemaIndex < 0 || !args[schemaIndex + 1]) fail("missing --output-schema input", 7);
const schema = JSON.parse(fs.readFileSync(args[schemaIndex + 1], "utf8"));
// Mirrors the OpenAI strict structured-output rules Codex enforces.
(function checkStrict(node) {
  if (Array.isArray(node)) return node.forEach(checkStrict);
  if (typeof node !== "object" || node === null) return;
  if ("allOf" in node) fail("output schema must not use allOf in strict mode", 7);
  if (node.properties) {
    if (node.additionalProperties !== false) fail("output schema must disallow additional properties", 7);
    for (const key of Object.keys(node.properties)) {
      if (!node.required?.includes(key)) fail("output schema must require every property: " + key, 7);
    }
    Object.values(node.properties).forEach(checkStrict);
  }
  for (const [key, value] of Object.entries(node)) if (key !== "properties") checkStrict(value);
})(schema);
if (env.T3_FAKE_CODEX_REQUIRE_IMAGE === "1" && (!args.includes("--image") || !args[args.indexOf("--image") + 1])) fail("missing --image input", 2);
if (env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK === "1" && !args.includes("--skip-git-repo-check")) fail("missing --skip-git-repo-check", 5);
if (env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN && !input.includes(env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN)) fail("stdin missing expected content", 3);
if (env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN && input.includes(env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN)) fail("stdin contained forbidden content", 4);
if (env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN && !args.join(" ").includes(env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN)) fail("args missing expected content", 6);
if (env.T3_FAKE_CODEX_STDERR) console.error(env.T3_FAKE_CODEX_STDERR);
const outputIndex = args.indexOf("--output-last-message");
if (outputIndex >= 0) fs.writeFileSync(args[outputIndex + 1], Buffer.from(env.T3_FAKE_CODEX_OUTPUT_B64 ?? "e30=", "base64"));
process.exitCode = Number(env.T3_FAKE_CODEX_EXIT_CODE ?? 0);
`,
    );
    return binDir;
  });
}

interface FakeCodexStall {
  readonly command: "exec" | "mcp list";
  readonly pidPath: string;
}

function withFakeCodexEnv<A, E, R>(
  input: {
    output: string;
    stall?: FakeCodexStall;
    exitCode?: number;
    stderr?: string;
    requireImage?: boolean;
    requireSkipGitRepoCheck?: boolean;
    argsMustContain?: string;
    stdinMustContain?: string;
    stdinMustNotContain?: string;
  },
  effect: Effect.Effect<A, E, R>,
) {
  return Effect.acquireUseRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
      const binDir = yield* makeFakeCodexBinary(tempDir, input.stall);
      const previousPath = process.env.PATH;
      const previousOutput = process.env.T3_FAKE_CODEX_OUTPUT_B64;
      const previousExitCode = process.env.T3_FAKE_CODEX_EXIT_CODE;
      const previousStderr = process.env.T3_FAKE_CODEX_STDERR;
      const previousRequireImage = process.env.T3_FAKE_CODEX_REQUIRE_IMAGE;
      const previousRequireSkipGitRepoCheck = process.env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK;
      const previousArgsMustContain = process.env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN;
      const previousStdinMustContain = process.env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN;
      const previousStdinMustNotContain = process.env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN;

      yield* Effect.sync(() => {
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;
        process.env.T3_FAKE_CODEX_OUTPUT_B64 = Buffer.from(input.output, "utf8").toString("base64");

        if (input.exitCode !== undefined) {
          process.env.T3_FAKE_CODEX_EXIT_CODE = String(input.exitCode);
        } else {
          delete process.env.T3_FAKE_CODEX_EXIT_CODE;
        }

        if (input.stderr !== undefined) {
          process.env.T3_FAKE_CODEX_STDERR = input.stderr;
        } else {
          delete process.env.T3_FAKE_CODEX_STDERR;
        }

        if (input.requireImage) {
          process.env.T3_FAKE_CODEX_REQUIRE_IMAGE = "1";
        } else {
          delete process.env.T3_FAKE_CODEX_REQUIRE_IMAGE;
        }

        if (input.requireSkipGitRepoCheck) {
          process.env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK = "1";
        } else {
          delete process.env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK;
        }

        if (input.argsMustContain !== undefined) {
          process.env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN = input.argsMustContain;
        } else {
          delete process.env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN;
        }

        if (input.stdinMustContain !== undefined) {
          process.env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN = input.stdinMustContain;
        } else {
          delete process.env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN;
        }

        if (input.stdinMustNotContain !== undefined) {
          process.env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN = input.stdinMustNotContain;
        } else {
          delete process.env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN;
        }
      });

      return {
        previousPath,
        previousOutput,
        previousExitCode,
        previousStderr,
        previousRequireImage,
        previousRequireSkipGitRepoCheck,
        previousArgsMustContain,
        previousStdinMustContain,
        previousStdinMustNotContain,
      };
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        process.env.PATH = previous.previousPath;

        if (previous.previousOutput === undefined) {
          delete process.env.T3_FAKE_CODEX_OUTPUT_B64;
        } else {
          process.env.T3_FAKE_CODEX_OUTPUT_B64 = previous.previousOutput;
        }

        if (previous.previousExitCode === undefined) {
          delete process.env.T3_FAKE_CODEX_EXIT_CODE;
        } else {
          process.env.T3_FAKE_CODEX_EXIT_CODE = previous.previousExitCode;
        }

        if (previous.previousStderr === undefined) {
          delete process.env.T3_FAKE_CODEX_STDERR;
        } else {
          process.env.T3_FAKE_CODEX_STDERR = previous.previousStderr;
        }

        if (previous.previousRequireImage === undefined) {
          delete process.env.T3_FAKE_CODEX_REQUIRE_IMAGE;
        } else {
          process.env.T3_FAKE_CODEX_REQUIRE_IMAGE = previous.previousRequireImage;
        }

        if (previous.previousRequireSkipGitRepoCheck === undefined) {
          delete process.env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK;
        } else {
          process.env.T3_FAKE_CODEX_REQUIRE_SKIP_GIT_REPO_CHECK =
            previous.previousRequireSkipGitRepoCheck;
        }

        if (previous.previousArgsMustContain === undefined) {
          delete process.env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN;
        } else {
          process.env.T3_FAKE_CODEX_ARGS_MUST_CONTAIN = previous.previousArgsMustContain;
        }

        if (previous.previousStdinMustContain === undefined) {
          delete process.env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN;
        } else {
          process.env.T3_FAKE_CODEX_STDIN_MUST_CONTAIN = previous.previousStdinMustContain;
        }

        if (previous.previousStdinMustNotContain === undefined) {
          delete process.env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN;
        } else {
          process.env.T3_FAKE_CODEX_STDIN_MUST_NOT_CONTAIN = previous.previousStdinMustNotContain;
        }
      }),
  );
}

const CodexTextGenerationTestLayer = makeCodexTextGenerationTestLayer(process.cwd());

it("clamps unsupported Astra reasoning efforts before invoking the CLI", () => {
  expect(
    resolveCodexTextGenerationReasoningEffort("gpt-6-astra", {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "ultra" }],
    }),
  ).toBe("max");
});

it.layer(CodexTextGenerationTestLayer)("CodexTextGenerationLive", (it) => {
  for (const command of ["exec", "mcp list"] as const) {
    it.effect(`kills a stalled ${command} CLI that ignores SIGTERM on interruption`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-stall-" });
        const pidPath = path.join(dir, "codex.pid");
        yield* withFakeCodexEnv(
          { output: "", stall: { command, pidPath } },
          Effect.gen(function* () {
            const textGeneration = yield* TextGeneration;
            const fiber = yield* textGeneration
              .generateThreadTitle({
                cwd: process.cwd(),
                message: "Name this thread",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              })
              .pipe(Effect.forkScoped);
            const pid = yield* awaitStalledCli(pidPath);

            const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
            yield* awaitProcessExit(pid, TestClock.adjust("100 millis"));
            yield* Fiber.join(interrupted);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          }),
        );
      }),
    );
  }

  for (const effort of ["high", undefined] as const) {
    it.effect(`uses reported auxiliary effort controls: ${effort ?? "none"}`, () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ subject: "Use reported model", body: "" }),
          argsMustContain: effort
            ? 'model_reasoning_effort="high"'
            : "--model gpt-reported --output-schema",
        },
        Effect.gen(function* () {
          const textGeneration = yield* makeCodexTextGeneration(undefined, process.env, () =>
            Effect.succeed(
              createReportedCodexModelCapabilities({
                model: "gpt-reported",
                supportedReasoningEfforts: effort ? [{ reasoningEffort: effort }] : [],
              }),
            ),
          );
          const result = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: null,
            stagedSummary: "M file",
            stagedPatch: "diff",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-reported" },
          });
          expect(result.subject).toBe("Use reported model");
        }),
      ),
    );
  }
  it.effect("routes auxiliary prompts to the instance provider after filtering user flags", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Provider-bound", body: "" }),
        argsMustContain: 'model_provider="team"',
      },
      Effect.gen(function* () {
        const generation = yield* makeCodexTextGeneration({
          binaryPath: "",
          homePath: "",
          launchArgs: '-c model_provider="wrong"',
          modelProvider: "team",
        });
        const result = yield* generation.generateCommitMessage({
          cwd: process.cwd(),
          branch: null,
          stagedSummary: "M file",
          stagedPatch: "diff",
        });
        expect(result.subject).toBe("Provider-bound");
      }),
    ),
  );

  it.effect("generates and sanitizes commit messages without branch by default", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject:
            "  Add important change to the system with too much detail and a trailing period.\nsecondary line",
          body: "\n- added migration\n- updated tests\n",
        }),
        stdinMustNotContain: "branch must be a short semantic git branch fragment",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
        });

        expect(generated.subject.length).toBeLessThanOrEqual(72);
        expect(generated.subject.endsWith(".")).toBe(false);
        expect(generated.body).toBe("- added migration\n- updated tests");
        expect(generated.branch).toBeUndefined();
      }),
    ),
  );

  it.effect("generates commit message with branch when includeBranch is true", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
          branch: "fix/important-system-change",
        }),
        stdinMustContain: "branch must be a short semantic git branch fragment",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          includeBranch: true,
        });

        expect(generated.subject).toBe("Add important change");
        expect(generated.branch).toBe("fix/important-system-change");
      }),
    ),
  );

  it.effect("runs Codex with plugins off so no marketplace upgrade starts", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Add important change", body: "" }),
        argsMustContain: "-c features.plugins=false",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
        });
        expect(generated.subject).toBe("Add important change");
      }),
    ),
  );

  it.effect("turns off each MCP server the user's Codex config would start", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Add important change", body: "" }),
        argsMustContain:
          '--config mcp_servers={"github"={enabled=false},"my.server"={enabled=false}} exec',
      },
      Effect.gen(function* () {
        process.env.T3_FAKE_CODEX_MCP_LIST = JSON.stringify([
          { name: "github", enabled: true },
          { name: "off", enabled: false },
          { name: "my.server", enabled: true },
        ]);
        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
        });
        expect(generated.subject).toBe("Add important change");
      }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.T3_FAKE_CODEX_MCP_LIST))),
    ),
  );

  it.effect("passes new Codex reasoning efforts from model selections to the CLI", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        argsMustContain: 'model_reasoning_effort="ultra"',
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.6-sol",
            options: [{ id: "reasoningEffort", value: "ultra" }],
          },
        });

        expect(generated.subject).toBe("Add important change");
      }),
    ),
  );

  it.effect("generates PR content and trims markdown body", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "  Improve orchestration flow\nwith ignored suffix",
          body: "\n## Summary\n- improve flow\n\n## Testing\n- bun test\n\n",
        }),
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generatePrContent({
          cwd: process.cwd(),
          baseBranch: "main",
          headBranch: "feature/codex-effect",
          commitSummary: "feat: improve orchestration flow",
          diffSummary: "2 files changed",
          diffPatch: "diff --git a/a.ts b/a.ts",
        });

        expect(generated.title).toBe("Improve orchestration flow");
        expect(generated.body.startsWith("## Summary")).toBe(true);
        expect(generated.body.endsWith("\n\n")).toBe(false);
      }),
    ),
  );

  it.effect("generates branch names and normalizes branch fragments", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          type: "feat",
          branch: "  Feat/Session  ",
        }),
        stdinMustNotContain: "Image attachments supplied to the model",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateBranchName({
          cwd: process.cwd(),
          message: "Please update session handling.",
        });

        expect(generated.branch).toBe("feat/session");
      }),
    ),
  );

  it.effect("omits attachment metadata section when no attachments are provided", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          type: "feat",
          branch: "fix/session-timeout",
        }),
        stdinMustNotContain: "Attachment metadata:",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateBranchName({
          cwd: process.cwd(),
          message: "Fix timeout behavior.",
        });

        expect(generated.branch).toBe("fix/session-timeout");
      }),
    ),
  );

  it.effect("passes image attachments through as codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          type: "feat",
          branch: "fix/ui-regression",
        }),
        requireImage: true,
        stdinMustContain: "Attachment metadata:",
      },
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentId = `thread-branch-image-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const attachmentPath = path.join(process.cwd(), "attachments", `${attachmentId}.png`);
        yield* fs.makeDirectory(path.join(process.cwd(), "attachments"), { recursive: true });
        yield* fs.writeFile(attachmentPath, Buffer.from("hello"));

        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration
          .generateBranchName({
            cwd: process.cwd(),
            message: "Fix layout bug from screenshot.",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "bug.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          })
          .pipe(Effect.ensuring(fs.remove(attachmentPath).pipe(Effect.catch(() => Effect.void))));

        expect(generated.branch).toBe("fix/ui-regression");
      }),
    ),
  );

  it.effect("resolves persisted attachment ids to files for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          type: "feat",
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentId = `thread-1-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const imagePath = path.join(process.cwd(), "attachments", `${attachmentId}.png`);
        yield* fs.makeDirectory(path.join(process.cwd(), "attachments"), { recursive: true });
        yield* fs.writeFile(imagePath, Buffer.from("hello"));

        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration
          .generateBranchName({
            cwd: process.cwd(),
            message: "Fix layout bug from screenshot.",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "bug.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          })
          .pipe(
            Effect.tap(() =>
              fs.stat(imagePath).pipe(
                Effect.map((fileInfo) => {
                  expect(fileInfo.type).toBe("File");
                }),
              ),
            ),
            Effect.ensuring(fs.remove(imagePath).pipe(Effect.catch(() => Effect.void))),
          );

        expect(generated.branch).toBe("fix/ui-regression");
      }),
    ),
  );

  it.effect("ignores missing attachment ids for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          type: "feat",
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const missingAttachmentId = `thread-missing-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const missingPath = path.join(process.cwd(), "attachments", `${missingAttachmentId}.png`);
        yield* fs.remove(missingPath).pipe(Effect.catch(() => Effect.void));

        const textGeneration = yield* TextGeneration;
        const result = yield* textGeneration
          .generateBranchName({
            cwd: process.cwd(),
            message: "Fix layout bug from screenshot.",
            attachments: [
              {
                type: "image",
                id: missingAttachmentId,
                name: "outside.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({ _tag: "Left" as const, left: error }),
              onSuccess: (value) => ({ _tag: "Right" as const, right: value }),
            }),
          );

        expect(result._tag).toBe("Left");
        if (result._tag === "Left") {
          expect(result.left).toBeInstanceOf(TextGenerationError);
          expect(result.left.message).toContain("missing --image input");
        }
      }),
    ),
  );

  it.effect("generates and sanitizes thread titles", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: '  "Fix sidebar sizing."\nIgnored second line',
          needsRefinement: false,
        }),
        requireSkipGitRepoCheck: true,
        stdinMustContain: "team/repo#42: Fix native transport",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Fix the sidebar sizing regression in the desktop layout.",
          linkedContext: "team/repo#42: Fix native transport",
          model: "gpt-5.3-codex",
        });

        expect(generated.title).toBe("Fix sidebar sizing");
      }),
    ),
  );

  it.effect("sends thread title instructions to the Codex prompt", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Reconnect failures", needsRefinement: false }),
        stdinMustContain: "- Additional instructions:\nUse two to four words.",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Investigate reconnect failures",
          instructions: "Use two to four words.",
        });

        expect(generated.title).toBe("Reconnect failures");
      }),
    ),
  );

  it.effect.each([false, true])("preserves thread title needsRefinement=%s", (needsRefinement) =>
    withFakeCodexEnv(
      { output: JSON.stringify({ title: "Fix sidebar sizing", needsRefinement }) },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Fix the sidebar sizing regression in the desktop layout.",
        });

        expect(generated).toEqual({ title: "Fix sidebar sizing", needsRefinement });
      }),
    ),
  );

  it.effect("includes image attachments when generating thread titles", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "Fix visual regression",
          needsRefinement: false,
        }),
        requireImage: true,
        stdinMustContain: "Attachment metadata:",
      },
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentId = `thread-title-image-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const attachmentPath = path.join(process.cwd(), "attachments", `${attachmentId}.png`);
        yield* fs.makeDirectory(path.join(process.cwd(), "attachments"), { recursive: true });
        yield* fs.writeFile(attachmentPath, Buffer.from("hello"));

        const textGeneration = yield* TextGeneration;
        const generated = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "bug.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            model: "gpt-5.3-codex",
          })
          .pipe(Effect.ensuring(fs.remove(attachmentPath).pipe(Effect.catch(() => Effect.void))));

        expect(generated.title).toBe("Fix visual regression");
      }),
    ),
  );

  it.effect("truncates long thread-title prompts before sending them to codex", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "Trimmed prompt title",
          needsRefinement: false,
        }),
        stdinMustContain: "prefix",
        stdinMustNotContain: "forbidden-tail",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: `${"prefix ".repeat(1500)}forbidden-tail`,
          model: "gpt-5.3-codex",
        });

        expect(generated.title).toBe("Trimmed prompt title");
      }),
    ),
  );

  it.effect(
    "fails with typed TextGenerationError when codex returns wrong thread-title payload shape",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            type: "feat",
            branch: "not-a-title",
          }),
        },
        Effect.gen(function* () {
          const textGeneration = yield* TextGeneration;

          const result = yield* textGeneration
            .generateThreadTitle({
              cwd: process.cwd(),
              message: "Fix websocket reconnect flake",
              model: "gpt-5.3-codex",
            })
            .pipe(
              Effect.match({
                onFailure: (error) => ({ _tag: "Left" as const, left: error }),
                onSuccess: (value) => ({ _tag: "Right" as const, right: value }),
              }),
            );

          expect(result._tag).toBe("Left");
          if (result._tag === "Left") {
            expect(result.left).toBeInstanceOf(TextGenerationError);
            expect(result.left.message).toContain("Codex returned invalid structured output");
          }
        }),
      ),
  );

  it.effect("fails when the generated thread title sanitizes to empty", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "...",
          needsRefinement: false,
        }),
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const result = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix websocket reconnect flake",
            model: "gpt-5.3-codex",
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({ _tag: "Left" as const, left: error }),
              onSuccess: (value) => ({ _tag: "Right" as const, right: value }),
            }),
          );

        expect(result._tag).toBe("Left");
        if (result._tag === "Left") {
          expect(result.left).toBeInstanceOf(TextGenerationError);
          expect(result.left.message).toContain("Codex returned an empty thread title");
        }
      }),
    ),
  );

  it.effect(
    "fails with typed TextGenerationError when codex returns wrong branch payload shape",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            title: "This is not a branch payload",
          }),
        },
        Effect.gen(function* () {
          const textGeneration = yield* TextGeneration;

          const result = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Fix websocket reconnect flake",
            })
            .pipe(
              Effect.match({
                onFailure: (error) => ({ _tag: "Left" as const, left: error }),
                onSuccess: (value) => ({ _tag: "Right" as const, right: value }),
              }),
            );

          expect(result._tag).toBe("Left");
          if (result._tag === "Left") {
            expect(result.left).toBeInstanceOf(TextGenerationError);
            expect(result.left.message).toContain("Codex returned invalid structured output");
          }
        }),
      ),
  );

  it.effect("returns typed TextGenerationError when codex exits non-zero", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "ignored", body: "" }),
        exitCode: 1,
        stderr: "codex execution failed",
      },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const result = yield* textGeneration
          .generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-error",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({ _tag: "Left" as const, left: error }),
              onSuccess: (value) => ({ _tag: "Right" as const, right: value }),
            }),
          );

        expect(result._tag).toBe("Left");
        if (result._tag === "Left") {
          expect(result.left).toBeInstanceOf(TextGenerationError);
          expect(result.left.message).toContain("Codex CLI command failed: codex execution failed");
        }
      }),
    ),
  );

  it.effect("sends the review guide schema in strict form and decodes a nullable file note", () => {
    const output = {
      stops: [
        {
          title: "Settings layout",
          summary: "Widens the editor.",
          attention: null,
          excerpts: [{ path: "a.ts", side: "new", start: 1, end: 5, caption: "" }],
          files: [{ path: "a.ts", note: null }],
          notes: [],
          questions: ["Does it wrap?"],
        },
      ],
    };
    return withFakeCodexEnv(
      { output: JSON.stringify(output) },
      Effect.gen(function* () {
        const textGeneration = yield* TextGeneration;

        const generated = yield* textGeneration.generateStructuredJson({
          operation: "prHub.reviewGuide",
          cwd: process.cwd(),
          prompt: "Write a review guide.",
          outputSchema: ReviewGuideModelOutput,
        });

        expect(generated).toEqual(output);
      }),
    );
  });
});

it("folds checked constraints into their schema instead of emitting allOf", () => {
  expect(toCodexOutputJsonSchema(Schema.Struct({ line: PositiveInt }))).toEqual({
    type: "object",
    properties: { line: { type: "integer", minimum: 1 } },
    required: ["line"],
    additionalProperties: false,
  });
  expect(
    toCodexOutputJsonSchema(Schema.Array(Schema.String).check(Schema.isMaxLength(32))),
  ).toEqual({ type: "array", items: { type: "string" }, maxItems: 32 });
});
