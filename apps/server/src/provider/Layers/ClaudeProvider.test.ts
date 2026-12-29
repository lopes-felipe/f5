import { compareCliVersions } from "../cliVersion.ts";
import { describe, expect, it } from "vitest";
import { it as effectIt } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Layer, Sink, Stream } from "effect";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/unstable/process";
import {
  MODEL_OPTIONS_BY_PROVIDER,
  ProviderInstanceId,
  type ClaudeSettings,
} from "@t3tools/contracts";
import { getReasoningEffortOptions } from "@t3tools/shared/model";

import {
  checkClaudeProviderStatus,
  claudeSessionModelGateMessage,
  getBuiltInClaudeModelsForVersion,
  getClaudeModelCapabilities,
  makePendingClaudeProvider,
  resolveClaudeApiModelId,
  normalizeClaudeCliEffort,
  resolveClaudeEffort,
  VERSION_GATED_CLAUDE_MODELS,
  parseClaudeInitializationModels,
  claudeGatewayDiscoveryGraceMs,
} from "./ClaudeProvider.ts";

const encoder = new TextEncoder();

// Keep provider probes deterministic even when user or managed Claude settings define a proxy.
const isolatedNodeServices = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return { ...fs, readFileString: () => Effect.succeed("{}") };
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

effectIt.effect.each([
  { delay: "19 seconds", elapsed: "19 seconds", status: "ready" },
  { delay: "1 minute", elapsed: "21 seconds", status: "error" },
] as const)("bounds slow Claude version probes ($delay)", ({ delay, elapsed, status }) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        const args = (command as unknown as { args: ReadonlyArray<string> }).args;
        return args[0] === "--version"
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep(delay)),
              Effect.as(mockHandle({ stdout: "claude 2.1.0\n", stderr: "", code: 0 })),
            )
          : Effect.succeed(mockHandle({ stdout: '{"loggedIn":true}', stderr: "", code: 0 }));
      }),
    );
    const fiber = yield* checkClaudeProviderStatus(claudeSettings, capabilitiesProbe).pipe(
      Effect.provide(Layer.merge(isolatedNodeServices, spawner)),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust(elapsed);
    const result = yield* Fiber.join(fiber);
    expect(result.status).toBe(status);
    expect(result.version).toBe(status === "ready" ? "2.1.0" : null);
  }),
);

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockClaudeVersionLayer(version: string, auth = '{"loggedIn":true}', code = 0) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      if (cmd.args.join(" ") === "auth status") {
        return Effect.succeed(mockHandle({ stdout: auth, stderr: "", code: 0 }));
      }
      if (cmd.args.join(" ") !== "--version") {
        return Effect.succeed(
          mockHandle({
            stdout: "",
            stderr: `Unexpected args: ${cmd.args.join(" ")}`,
            code: 1,
          }),
        );
      }
      return Effect.succeed(mockHandle({ stdout: `claude ${version}\n`, stderr: "", code }));
    }),
  );
}

function mockClaudeSpawnFailureLayer(description: string) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description,
        }),
      ),
    ),
  );
}

const claudeSettings = {
  enabled: true,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: 0,
  resumeCompactionPrompt: false,
} satisfies ClaudeSettings;

const capabilitiesProbe = () =>
  Effect.succeed({
    email: "claude@example.com",
    subscriptionType: "ClaudeMaxSubscription",
    tokenSource: undefined,
    slashCommands: [],
  });

function runStatusForVersion(version: string) {
  return Effect.runPromise(
    checkClaudeProviderStatus(claudeSettings, capabilitiesProbe).pipe(
      Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer(version))),
    ),
  );
}

it("runs the version and auth probes in the given directory", async () => {
  const cwds: Array<string | undefined> = [];
  const spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        args: ReadonlyArray<string>;
        options?: { cwd?: string };
      };
      cwds.push(cmd.options?.cwd);
      return Effect.succeed(
        mockHandle({
          stdout: cmd.args[0] === "--version" ? "claude 2.1.0\n" : '{"loggedIn":true}',
          stderr: "",
          code: 0,
        }),
      );
    }),
  );
  await Effect.runPromise(
    checkClaudeProviderStatus(claudeSettings, capabilitiesProbe, {}, "/state/dir").pipe(
      Effect.provide(Layer.merge(isolatedNodeServices, spawner)),
    ),
  );
  expect(cwds).toEqual(["/state/dir", "/state/dir"]);
});

function runStatusForVersionWithSettings(version: string, settings: ClaudeSettings) {
  return Effect.runPromise(
    checkClaudeProviderStatus(settings, capabilitiesProbe).pipe(
      Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer(version))),
    ),
  );
}

function modelSlugs(snapshot: Awaited<ReturnType<typeof runStatusForVersion>>) {
  return snapshot.models.filter((model) => !model.isUnlisted).map((model) => model.slug);
}

function expectGatedModelsVisible(slugs: ReadonlyArray<string>) {
  expect(slugs).toContain("claude-opus-5-5");
  expect(slugs).toContain("claude-opus-5");
  expect(slugs).toContain("claude-fable-5-2");
  expect(slugs).toContain("claude-fable-5-1");
  expect(slugs).toContain("claude-fable-5");
  expect(slugs).toContain("claude-sonnet-5");
  expect(slugs).toContain("claude-opus-4-8");
  expect(slugs).toContain("claude-opus-4-7");
}

describe("checkClaudeProviderStatus", () => {
  it.each(["2.1.289", "2.1.290"])("gates Fable 5.2 and its aliases at %s", async (version) => {
    const snapshot = await runStatusForVersionWithSettings(version, {
      ...claudeSettings,
      customModels: [
        "fable",
        "claude-fable",
        "fable-5.2",
        "fable-5-2",
        "claude-fable-5.2",
        "claude-fable-5-2[1m]",
        "fable-5.1",
      ],
    });
    const slugs = modelSlugs(snapshot);
    expect(slugs.filter((slug) => slug === "claude-fable-5-2")).toHaveLength(
      version === "2.1.290" ? 1 : 0,
    );
    expect(slugs.filter((slug) => slug === "claude-fable-5-1")).toHaveLength(1);
  });

  it.each(["2.1.279", "2.1.280"])("gates Opus 5.5 and bare aliases at %s", async (version) => {
    const snapshot = await runStatusForVersionWithSettings(version, {
      ...claudeSettings,
      customModels: [
        "opus",
        "claude-opus",
        "opus-5.5",
        "opus-5-5",
        "claude-opus-5.5",
        "claude-opus-5-5[1m]",
        "opus-5",
      ],
    });
    const slugs = modelSlugs(snapshot);
    expect(slugs.filter((slug) => slug === "claude-opus-5-5")).toHaveLength(
      version === "2.1.280" ? 1 : 0,
    );
    expect(slugs[0]).toBe(version === "2.1.280" ? "claude-opus-5-5" : "claude-opus-5");
    expect(slugs.filter((slug) => slug === "claude-opus-5")).toHaveLength(1);
    expect(snapshot.message).toContain("Claude Opus 5.6. Upgrade to v2.1.354");
  });

  it("keeps Fable 5.1 visible between the Fable and Opus 5.5 gates", async () => {
    const snapshot = await runStatusForVersion("2.1.260");
    expect(snapshot.message).toContain("Claude Opus 5.6");
    expect(modelSlugs(snapshot)).toContain("claude-fable-5-1");
    expect(modelSlugs(snapshot)).not.toContain("claude-opus-5-5");
  });

  it.each([
    ['{"loggedIn":false,"authMethod":"none"}', "unauthenticated"],
    ['{"unexpected":"response"}', "unknown"],
  ])("does not treat SDK initialization as a login: %s", async (auth, expected) => {
    const snapshot = await Effect.runPromise(
      checkClaudeProviderStatus(claudeSettings, capabilitiesProbe, {}).pipe(
        Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer("2.1.257", auth))),
      ),
    );
    expect(snapshot.auth.status).toBe(expected);
    expect(snapshot.auth.email).toBeUndefined();
    expect(snapshot.status).not.toBe("ready");
  });
  const accountlessCapabilities = () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      slashCommands: [],
    });
  const runLoggedOutStatus = (environment: NodeJS.ProcessEnv) =>
    Effect.runPromise(
      checkClaudeProviderStatus(claudeSettings, accountlessCapabilities, environment).pipe(
        Effect.provide(
          Layer.merge(
            isolatedNodeServices,
            mockClaudeVersionLayer("2.1.257", '{"loggedIn":false,"authMethod":"none"}'),
          ),
        ),
      ),
    );
  it.each(["https://proxy.example/api", "http://localhost:8080"])(
    "keeps Claude ready behind the custom API endpoint %s",
    async (baseUrl) => {
      const snapshot = await runLoggedOutStatus({ ANTHROPIC_BASE_URL: baseUrl });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth).toMatchObject({
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
      });
    },
  );
  it.each([
    "",
    "https://api.anthropic.com",
    "https://api.anthropic.com:8443",
    "openrouter.ai/api",
    "localhost:8080",
    "ftp://proxy.example",
  ])("keeps Claude logged out when the endpoint is %j", async (baseUrl) => {
    const snapshot = await runLoggedOutStatus({ ANTHROPIC_BASE_URL: baseUrl });
    expect(snapshot.status).toBe("error");
    expect(snapshot.auth.status).toBe("unauthenticated");
    expect(snapshot.auth.type).toBeUndefined();
  });
  it.each(["2.1.256", "2.1.257"])("gates Fable 5.1 and custom aliases at %s", async (version) => {
    const snapshot = await runStatusForVersionWithSettings(version, {
      ...claudeSettings,
      customModels: ["fable", "fable-5.1", "fable-5-1", "claude-fable-5-1[1m]", "fable-5"],
    });
    const slugs = modelSlugs(snapshot);
    expect(slugs.filter((slug) => slug === "claude-fable-5-1")).toHaveLength(
      version === "2.1.257" ? 1 : 0,
    );
    expect(slugs.filter((slug) => slug === "claude-fable-5")).toHaveLength(1);
    const gate = VERSION_GATED_CLAUDE_MODELS.find(
      (candidate) => compareCliVersions(version, candidate.minVersion) < 0,
    );
    if (gate) expect(snapshot.message).toContain(`Upgrade to v${gate.minVersion}`);
    else expect(snapshot.message).toBeUndefined();
  });

  it("filters Claude Opus 5 and shows the newest model upgrade message before the minimum CLI version", async () => {
    const snapshot = await runStatusForVersion("2.1.169");

    expect(snapshot.status).toBe("ready");
    expect(snapshot.message).toBe(
      "Claude Code v2.1.169 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot)).toEqual([
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ]);
  });

  it("uses the newest model upgrade message when the CLI version misses multiple gates", async () => {
    const snapshot = await runStatusForVersion("2.1.153");

    expect(snapshot.status).toBe("ready");
    expect(snapshot.message).toBe(
      "Claude Code v2.1.153 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot)).toEqual([
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ]);
  });

  it("uses the newest model upgrade message when a CLI version misses all gated models", async () => {
    const snapshot = await runStatusForVersion("2.1.110");

    expect(snapshot.message).toBe(
      "Claude Code v2.1.110 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot)).toEqual([
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ]);
  });

  it("keeps Claude Fable 5 hidden while exposing Claude Opus 4.8 once that gate is met", async () => {
    const snapshot = await runStatusForVersion("2.1.154");

    expect(snapshot.message).toBe(
      "Claude Code v2.1.154 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot).slice(0, 2)).toEqual(["claude-opus-4-8", "claude-opus-4-7"]);
  });

  it("keeps Opus 5 gated at Claude Code v2.1.219", async () => {
    const snapshot = await runStatusForVersion("2.1.219");

    expect(snapshot.message).toBe(
      "Claude Code v2.1.219 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot)[0]).toBe("claude-fable-5");
    expect(modelSlugs(snapshot)).not.toContain("claude-opus-5");
  });

  it("exposes Claude Opus 5 first at Claude Code v2.1.220", async () => {
    const snapshot = await runStatusForVersion("2.1.220");

    expect(snapshot.message).toContain("Claude Opus 5.6");
    expect(modelSlugs(snapshot).slice(0, 4)).toEqual([
      "claude-opus-5",
      "claude-fable-5",
      "claude-sonnet-5",
      "claude-opus-4-8",
    ]);
  });

  it("preserves verified authentication and the upgrade hint when capability probing fails", async () => {
    const snapshot = await Effect.runPromise(
      checkClaudeProviderStatus(claudeSettings, () => Effect.sync(() => undefined)).pipe(
        Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer("2.1.219"))),
      ),
    );

    expect(snapshot.status).toBe("ready");
    expect(snapshot.auth.status).toBe("authenticated");
    expect(snapshot.message).toBe(
      "Claude Code v2.1.219 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot)).not.toContain("claude-opus-5");
  });

  it("explains the verified-version requirement when the CLI version is unparseable", async () => {
    const snapshot = await runStatusForVersion("not-a-version");

    expect(snapshot.message).toContain("could not verify the Claude Code version");
    expect(snapshot.message).toContain("requires v2.1.354 or newer");
    expectGatedModelsVisible(modelSlugs(snapshot));
  });

  it("keeps Opus 5 gated after the Fable gate is met", async () => {
    const snapshot = await runStatusForVersion("2.1.170");

    expect(snapshot.message).toBe(
      "Claude Code v2.1.170 is too old for Claude Opus 5.6. Upgrade to v2.1.354 or newer to access it.",
    );
    expect(modelSlugs(snapshot).slice(0, 3)).toEqual([
      "claude-fable-5",
      "claude-sonnet-5",
      "claude-opus-4-8",
    ]);
  });

  it("keeps gated models visible in disabled provider snapshots when the version is unknown", async () => {
    const snapshot = await Effect.runPromise(
      checkClaudeProviderStatus({ ...claudeSettings, enabled: false }, capabilitiesProbe).pipe(
        Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer("2.1.170"))),
      ),
    );

    expect(snapshot.status).toBe("disabled");
    expectGatedModelsVisible(modelSlugs(snapshot));
  });

  it("keeps gated models visible in spawn-failure snapshots when the version is unknown", async () => {
    const snapshot = await Effect.runPromise(
      checkClaudeProviderStatus(claudeSettings, capabilitiesProbe).pipe(
        Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeSpawnFailureLayer("boom"))),
      ),
    );

    expect(snapshot.status).toBe("error");
    expectGatedModelsVisible(modelSlugs(snapshot));
  });

  it("keeps gated aliases out of custom models on unsupported CLI versions", async () => {
    const snapshot = await runStatusForVersionWithSettings("2.1.169", {
      ...claudeSettings,
      customModels: [
        "opus",
        "opus-5",
        "claude-opus-5",
        "claude-opus-5[1m]",
        "fable",
        "fable-5",
        "claude-fable-5",
        "custom/claude-model",
      ],
    });

    const slugs = modelSlugs(snapshot);
    expect(slugs).not.toContain("claude-opus-5");
    expect(slugs).not.toContain("claude-fable-5");
    expect(slugs).toContain("custom/claude-model");
  });
});

describe("makePendingClaudeProvider", () => {
  it("keeps gate names consistent with built-in names", () => {
    const models = makePendingClaudeProvider(claudeSettings).models;
    for (const gate of VERSION_GATED_CLAUDE_MODELS)
      expect(gate.name).toBe(models.find((model) => model.slug === gate.slug)?.name);
  });

  it("matches contract membership while preserving the server leading order", () => {
    const slugs = makePendingClaudeProvider(claudeSettings).models.map((model) => model.slug);
    expect(new Set(slugs)).toEqual(
      new Set(MODEL_OPTIONS_BY_PROVIDER.claudeAgent.map((model) => model.slug)),
    );
    expect(slugs.slice(0, 8)).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
    ]);
    expect(VERSION_GATED_CLAUDE_MODELS[0]).toEqual({
      slug: "claude-opus-5-6",
      name: "Claude Opus 5.6",
      minVersion: "2.1.354",
      requiresKnownVersion: true,
    });
  });

  it("keeps gated models visible in pending provider snapshots when the version is unknown", () => {
    const snapshot = makePendingClaudeProvider(claudeSettings);

    expect(snapshot.status).toBe("warning");
    expectGatedModelsVisible(snapshot.models.map((model) => model.slug));
  });

  it("keeps gated aliases visible in pending custom models when the version is unknown", () => {
    const snapshot = makePendingClaudeProvider({
      ...claudeSettings,
      customModels: ["fable", "claude-opus-4-8", "custom/claude-model"],
    });
    const slugs = snapshot.models.map((model) => model.slug);

    expectGatedModelsVisible(slugs);
    expect(slugs).toContain("custom/claude-model");
  });
});

it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("version-gates %s", (slug) => {
  const model = (version: string | undefined) =>
    getBuiltInClaudeModelsForVersion(version).find((candidate) => candidate.slug === slug);
  for (const version of [undefined, "unknown", "2.1.353", "2.1.354-alpha.1"]) {
    expect(model(version)?.isUnlisted).toBe(true);
    expect(claudeSessionModelGateMessage(slug, version)).toContain("2.1.354");
  }
  expect(model("2.1.354")?.isUnlisted).not.toBe(true);
  expect(claudeSessionModelGateMessage(slug, "2.1.354")).toBeUndefined();
});

describe("getClaudeModelCapabilities", () => {
  it("keeps effort and Ultracode independent for Fable 5.2", () => {
    const caps = getClaudeModelCapabilities("fable");
    expect(caps.optionDescriptors?.map((descriptor) => descriptor.id)).toEqual([
      "effort",
      "ultracode",
    ]);
    expect(resolveClaudeEffort(caps, undefined)).toBe("high");
    expect(resolveClaudeEffort(caps, "xhigh")).toBe("xhigh");
    expect(normalizeClaudeCliEffort("xhigh")).toBe("xhigh");
    expect(normalizeClaudeCliEffort("ultrathink")).toBeUndefined();
    expect(
      resolveClaudeApiModelId({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "fable[200k]",
        options: [{ id: "contextWindow", value: "1m" }],
      }),
    ).toBe("claude-fable-5-2");
  });
  it("keeps Opus 5 descriptors aligned with shared metadata", () => {
    const caps = getClaudeModelCapabilities("claude-opus-5");
    const descriptors = caps.optionDescriptors ?? [];
    const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");

    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      "effort",
      "fastMode",
      "ultracode",
    ]);
    expect(
      effortDescriptor?.type === "select"
        ? effortDescriptor.options.map((option) => option.id)
        : [],
    ).toEqual(getReasoningEffortOptions("claudeAgent", "claude-opus-5"));
  });

  it("keeps Sonnet 5 server effort options aligned with shared metadata", () => {
    const caps = getClaudeModelCapabilities("claude-sonnet-5");
    const descriptors = caps.optionDescriptors ?? [];
    const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");

    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      "effort",
      "ultracode",
      "contextWindow",
    ]);
    expect(
      effortDescriptor?.type === "select"
        ? effortDescriptor.options.map((option) => option.id)
        : [],
    ).toEqual(getReasoningEffortOptions("claudeAgent", "claude-sonnet-5"));
  });

  it("keeps Fable 5 server effort options aligned with shared metadata", () => {
    const caps = getClaudeModelCapabilities("claude-fable-5");
    const descriptors = caps.optionDescriptors ?? [];
    const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");

    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      "effort",
      "ultracode",
      "contextWindow",
    ]);
    expect(effortDescriptor?.type).toBe("select");
    expect(
      effortDescriptor?.type === "select"
        ? effortDescriptor.options.map((option) => option.id)
        : [],
    ).toEqual(getReasoningEffortOptions("claudeAgent", "claude-fable-5"));
  });

  it("derives corrected Opus 4.x Fast Mode descriptors from shared metadata", () => {
    // Opus 4.8 fast mode is deprecated (removed 2026-11-30); only an executable report enables it.
    expect(
      getClaudeModelCapabilities("claude-opus-4-8").optionDescriptors?.map(
        (descriptor) => descriptor.id,
      ),
    ).toEqual(["effort", "ultracode", "contextWindow"]);
    expect(
      getClaudeModelCapabilities("claude-opus-4-6").optionDescriptors?.map(
        (descriptor) => descriptor.id,
      ),
    ).toEqual(["effort", "contextWindow"]);
    expect(
      getClaudeModelCapabilities("claude-opus-4-5").optionDescriptors?.map(
        (descriptor) => descriptor.id,
      ),
    ).toEqual(["effort"]);
  });
});

describe("resolveClaudeApiModelId", () => {
  it("keeps native Opus 5.5 context bare despite stale context options", () => {
    expect(
      resolveClaudeApiModelId({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
        options: [{ id: "contextWindow", value: "1m" }],
      }),
    ).toBe("claude-opus-5-5");
  });

  it("applies the 1M suffix only to context-window capable Claude models", () => {
    expect(
      resolveClaudeApiModelId({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
        options: [{ id: "contextWindow", value: "1m" }],
      }),
    ).toBe("claude-fable-5[1m]");
    expect(
      resolveClaudeApiModelId({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
        options: [{ id: "contextWindow", value: "1m" }],
      }),
    ).toBe("claude-haiku-4-5");
    expect(
      resolveClaudeApiModelId({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5",
        options: [{ id: "contextWindow", value: "1m" }],
      }),
    ).toBe("claude-opus-5");
  });
});

describe("Claude version gates", () => {
  it.each(["fable", "claude-fable", "fable[200k]"])(
    "warns saved sessions using %s below the Fable 5.2 version gate",
    (model) => {
      expect(claudeSessionModelGateMessage(model, "2.1.289")).toBe(
        "This session runs Claude Code v2.1.289, which is too old for Claude Fable 5.2. Upgrade to v2.1.290 or newer.",
      );
      expect(claudeSessionModelGateMessage(model, "2.1.290")).toBeUndefined();
      expect(claudeSessionModelGateMessage(model, undefined)).toBeUndefined();
    },
  );

  it("orders minimum versions descending so the first failing gate recommends a sufficient upgrade", () => {
    for (let i = 1; i < VERSION_GATED_CLAUDE_MODELS.length; i++) {
      expect(
        compareCliVersions(
          VERSION_GATED_CLAUDE_MODELS[i - 1]!.minVersion,
          VERSION_GATED_CLAUDE_MODELS[i]!.minVersion,
        ),
      ).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("claudeGatewayDiscoveryGraceMs", () => {
  it.each([
    { enabled: "", url: "https://gateway.example", timeout: "10", expected: 0 },
    { enabled: "0", url: "https://gateway.example", timeout: "10", expected: 0 },
    { enabled: " FALSE ", url: "https://gateway.example", timeout: "10", expected: 0 },
    { enabled: "true", url: "", timeout: "10", expected: 0 },
    { enabled: "1", url: "https://gateway.example", timeout: "10", expected: 10 },
    { enabled: "1", url: "https://gateway.example", timeout: "invalid", expected: 3000 },
    { enabled: "1", url: "https://gateway.example", timeout: "-10", expected: 3000 },
  ])("resolves enabled discovery and valid timeouts: %o", ({ enabled, url, timeout, expected }) => {
    expect(
      claudeGatewayDiscoveryGraceMs({
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: enabled,
        ANTHROPIC_BASE_URL: url,
        CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: timeout,
      }),
    ).toBe(expected);
  });
});

describe("parseClaudeInitializationModels", () => {
  it("resolves aliases to canonical slugs, strips context suffixes and dedupes", () => {
    const models = parseClaudeInitializationModels([
      {
        value: "default",
        resolvedModel: "claude-cli-only-9[1m]",
        displayName: "CLI Only",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "max"],
      },
      { value: "claude-cli-only-9", displayName: "Duplicate", description: "" },
      {
        value: "claude-cli-other-9",
        resolvedModel: "backend/private",
        displayName: "Other CLI",
        description: "",
      },
    ] as never);
    expect(models.map((model) => [model.slug, model.name])).toEqual([
      ["claude-cli-only-9", "CLI Only"],
      ["claude-cli-other-9", "Other CLI"],
    ]);
    expect(models[0]?.capabilities.source).toBe("reported");
  });

  it("preserves selectable gateway values and separate context variants", () => {
    const models = parseClaudeInitializationModels([
      { value: "default", displayName: "Default", description: "" },
      {
        value: "gateway/reasoner[500k]",
        resolvedModel: "backend/internal-reasoner",
        displayName: "Gateway Reasoner",
        description: "",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
      },
      { value: "gateway/reasoner[1m]", displayName: "Large Reasoner", description: "" },
      { value: "gateway/reasoner[500k]", displayName: "Duplicate", description: "" },
    ] as never);
    expect(models.map(({ slug, name }) => [slug, name])).toEqual([
      ["gateway/reasoner[500k]", "Gateway Reasoner"],
      ["gateway/reasoner[1m]", "Large Reasoner"],
    ]);
    expect(models[0]?.capabilities.source).toBe("reported");
    expect(JSON.stringify(models[0]?.capabilities)).toContain("high");
  });

  it("omits catalog aliases and custom model duplicates without dropping unknown gateway ids", () => {
    const models = parseClaudeInitializationModels(
      [
        { value: "opus-5.5", displayName: "Alias", description: "" },
        { value: "opus-4.7", displayName: "Alias", description: "" },
        { value: "gateway/custom[500k]", displayName: "Custom variant", description: "" },
        {
          value: "gateway/alias",
          resolvedModel: "gateway/custom",
          displayName: "Custom alias",
          description: "",
        },
        { value: "team-alias", displayName: "Team", description: "" },
      ] as never,
      ["gateway/custom"],
    );
    expect(models.map(({ slug }) => slug)).toEqual(["team-alias"]);
  });
});

describe("current Claude catalog", () => {
  it.each([
    ["not-a-version", false],
    ["2.1.353", false],
    ["2.1.354-alpha.1", false],
    ["2.1.354", true],
  ] as const)("filters SDK-reported 5.6 models for runtime %s", async (version, supported) => {
    const models = parseClaudeInitializationModels([
      {
        value: "claude-opus-5-6",
        displayName: "Opus 5.6",
        description: "",
        supportsFastMode: true,
      },
      { value: "claude-sonnet-5-6", displayName: "Sonnet 5.6", description: "" },
    ]);
    const snapshot = await Effect.runPromise(
      checkClaudeProviderStatus(claudeSettings, () =>
        capabilitiesProbe().pipe(Effect.map((probe) => ({ ...probe, models }))),
      ).pipe(Effect.provide(Layer.merge(isolatedNodeServices, mockClaudeVersionLayer(version)))),
    );
    for (const { slug } of models) {
      const entry = snapshot.models.find((candidate) => candidate.slug === slug);
      expect(entry?.isUnlisted === true).toBe(!supported);
      expect(entry?.capabilities?.source === "reported").toBe(supported);
    }
  });

  it.each(["2.1.298", "2.1.299"])("keeps version-gated slugs resolvable on %s", async (version) => {
    const snapshot = await runStatusForVersion(version);
    for (const slug of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      expect(snapshot.models.find((model) => model.slug === slug)?.isUnlisted === true).toBe(
        version === "2.1.298",
      );
    }
    expect(snapshot.modelCatalog?.status).toBe("menu");
  });
  it("lists every gated model without an upgrade advisory on the bundled 2.1.354", async () => {
    const snapshot = await runStatusForVersion("2.1.354");
    for (const gate of VERSION_GATED_CLAUDE_MODELS)
      expect(snapshot.models.find((model) => model.slug === gate.slug)?.isUnlisted).not.toBe(true);
    expect(snapshot.message ?? "").not.toContain("too old");
  });
  it("warns a session whose observed runtime is older than its model needs", () => {
    expect(claudeSessionModelGateMessage("claude-sonnet-5-5", "2.1.298")).toBe(
      "This session runs Claude Code v2.1.298, which is too old for Claude Sonnet 5.5. Upgrade to v2.1.299 or newer.",
    );
    expect(claudeSessionModelGateMessage("claude-sonnet-5-5", "2.1.326")).toBeUndefined();
    expect(claudeSessionModelGateMessage("claude-sonnet-5-5", undefined)).toBeUndefined();
  });
  it("ignores unresolved bare aliases and formats resolved aliases", () => {
    expect(
      parseClaudeInitializationModels([
        { value: "haiku", displayName: "Default", description: "" },
        { value: "sonnet", displayName: "Default", description: "" },
        {
          value: "default",
          resolvedModel: "claude-opus-6",
          displayName: "Default (recommended)",
          description: "",
        },
      ]).map((model) => [model.slug, model.name]),
    ).toEqual([["claude-opus-6", "Claude Opus 6"]]);
  });
});

it("reports catalog failure on a known-version CLI error instead of switching to legacy retention", async () => {
  const snapshot = await Effect.runPromise(
    checkClaudeProviderStatus(claudeSettings, capabilitiesProbe).pipe(
      Effect.provide(
        Layer.merge(
          isolatedNodeServices,
          mockClaudeVersionLayer("2.1.298", '{"loggedIn":true}', 1),
        ),
      ),
    ),
  );
  expect(snapshot.version).toBe("2.1.298");
  expect(snapshot.modelCatalog?.status).toBe("failed");
});
