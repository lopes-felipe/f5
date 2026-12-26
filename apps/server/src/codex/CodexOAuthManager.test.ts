import { EventEmitter } from "node:events";

import { ProjectId, type ProviderSession } from "@t3tools/contracts";
import { CODEX_MCP_OAUTH_LOGIN_TIMEOUT_SEC } from "@t3tools/shared/codexOAuthTiming";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODEX_ADMIN_HUB_CONFIG_VERSION } from "../mcp/hub/nativeHubOptions.ts";
import { ProjectMcpConfigService } from "../mcp/ProjectMcpConfigService.ts";
import * as ProviderAccountProbes from "../profiles/ProviderAccountService.ts";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import type { CodexControlClient } from "./CodexControlClient.ts";
import {
  CodexControlClientRegistry,
  CodexControlClientRegistryError,
  type CodexOauthClientAccessInput,
} from "./CodexControlClientRegistry.ts";
import { CodexMcpEventBus } from "./CodexMcpEventBus.ts";
import { CodexMcpSyncService } from "./CodexMcpSyncService.ts";
import * as OAuthCallbackPreflight from "./CodexOAuthCallbackPreflight.ts";
import {
  CodexOAuthManager,
  CodexOAuthManagerLive,
  type McpOauthLoginStatusRequest,
} from "./CodexOAuthManager.ts";

const request: McpOauthLoginStatusRequest = {
  projectId: ProjectId.makeUnsafe("project-oauth"),
  serverName: "filesystem",
  binaryPath: "/tmp/codex",
  homePath: "/tmp/codex-home",
};

interface FakeOauthStatus {
  readonly name: string;
  readonly authStatus?: string;
  readonly startupStatus?: "starting" | "ready" | "failed" | "cancelled";
  readonly error?: string;
  readonly tools?: Record<string, unknown>;
  readonly resources?: ReadonlyArray<unknown>;
  readonly resourceTemplates?: ReadonlyArray<unknown>;
}

class FakeOauthClient extends EventEmitter {
  statuses: ReadonlyArray<FakeOauthStatus> = [
    {
      name: request.serverName,
      authStatus: "notLoggedIn",
    },
  ];
  readonly close = vi.fn();
  readonly startOAuthLogin = vi.fn(async () => ({
    authorizationUrl: "https://auth.example.test/login",
  }));
  readonly listMcpServerStatus = vi.fn(async () => ({
    data: this.statuses.map((status) => ({
      name: status.name,
      authStatus: status.authStatus,
      ...(status.startupStatus ? { startupStatus: status.startupStatus } : {}),
      ...(status.error ? { error: status.error } : {}),
      tools: status.tools ?? {},
      resources: status.resources ?? [],
      resourceTemplates: status.resourceTemplates ?? [],
    })),
    nextCursor: null,
  }));
}

function makeProviderServiceStub(input?: {
  readonly reloadMcpConfigForProject?: ProviderServiceShape["reloadMcpConfigForProject"];
}): ProviderServiceShape {
  const unused = () => Effect.die(new Error("unused in CodexOAuthManager tests"));

  return {
    startSession: (_threadId, _input) => unused(),
    replaceSession: () => unused(),
    sendTurn: (_input) => unused(),
    interruptTurn: (_input) => unused(),
    respondToRequest: (_input) => unused(),
    respondToUserInput: (_input) => unused(),
    respondToElicitation: (_input) => unused(),
    stopSessionIf: () => Effect.succeed(false),
    stopSession: (_input) => unused(),
    listStartingWorkspaces: () => Effect.succeed([]),
    listSessions: () => Effect.succeed([] satisfies ReadonlyArray<ProviderSession>),
    getSessionCapabilities: () => Effect.succeed(null),
    assertSessionAction: () => Effect.die(new Error("assertSessionAction is unused here")),
    getCapabilities: (_provider) => unused(),
    readThread: (_threadId) => unused(),
    rollbackConversation: (_input) => unused(),
    runOneOffPrompt: (_input) => unused(),
    compactConversation: (_input) => unused(),
    reloadMcpConfigForProject:
      input?.reloadMcpConfigForProject ?? ((_input) => Effect.succeed({ sessions: [] })),
    streamEvents: Stream.empty,
  };
}

const makeProjectMcpConfigServiceStub = (input?: {
  readonly oauthCallbackPort?: number;
  readonly oauthCallbackUrl?: string;
}) =>
  Layer.succeed(ProjectMcpConfigService, {
    readCommonStoredConfig: () => Effect.die(new Error("unused in CodexOAuthManager tests")),
    readProjectStoredConfig: (_projectId: ProjectId) =>
      Effect.die(new Error("unused in CodexOAuthManager tests")),
    readEffectiveStoredConfig: (_projectId: ProjectId) =>
      Effect.die(new Error("unused in CodexOAuthManager tests")),
    readEffectiveRuntimeConfig: (_projectId: ProjectId) =>
      Effect.die(new Error("unused in CodexOAuthManager tests")),
    readCommonConfig: () => Effect.die(new Error("unused in CodexOAuthManager tests")),
    replaceCommonConfig: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
    readProjectConfig: (_projectId) => Effect.die(new Error("unused in CodexOAuthManager tests")),
    replaceProjectConfig: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
    readEffectiveConfig: (_projectId: ProjectId) =>
      Effect.die(new Error("unused in CodexOAuthManager tests")),
    readCodexServers: (projectId) =>
      Effect.succeed({
        projectId,
        effectiveVersion: "mcp-version-1",
        servers: {},
        ...(input?.oauthCallbackPort ? { oauthCallbackPort: input.oauthCallbackPort } : {}),
        ...(input?.oauthCallbackUrl ? { oauthCallbackUrl: input.oauthCallbackUrl } : {}),
      }),
  });

async function withManagerRuntime(
  layer: Layer.Layer<CodexOAuthManager, never, never>,
  run: (runtime: ManagedRuntime.ManagedRuntime<CodexOAuthManager, never>) => Promise<void>,
) {
  const runtime = ManagedRuntime.make(layer);
  try {
    await run(runtime);
  } finally {
    await runtime.dispose();
  }
}

describe("CodexOAuthManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records a failed status when OAuth client acquisition fails", async () => {
    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexMcpSyncService, {
        getStatus: ({ projectId }) =>
          Effect.succeed({
            projectId,
            support: "supported" as const,
          }),
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(false),
        acquireOauthClient: (_input) =>
          Effect.fail(
            new CodexControlClientRegistryError({
              message: "boom",
            }),
          ),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await expect(
        runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* manager.startLogin(request);
          }),
        ),
      ).rejects.toThrow("boom");

      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );

      expect(status.status).toBe("failed");
      expect(status.error).toBe("boom");
    });
  });

  it("keeps setup pending while the OAuth control client is still starting", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;
    let resolveLease:
      | ((value: {
          readonly client: CodexControlClient;
          readonly release: Effect.Effect<void>;
        }) => void)
      | undefined;
    let resolveAcquireStarted: (() => void) | undefined;
    const leasePromise = new Promise<{
      readonly client: CodexControlClient;
      readonly release: Effect.Effect<void>;
    }>((resolve) => {
      resolveLease = resolve;
    });
    const acquireStarted = new Promise<void>((resolve) => {
      resolveAcquireStarted = resolve;
    });

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.promise(async () => {
            resolveAcquireStarted?.();
            return await leasePromise;
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const startLoginPromise = runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      await acquireStarted;

      const statusDuringSetup = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );

      expect(statusDuringSetup.status).toBe("pending");
      expect(client.startOAuthLogin).not.toHaveBeenCalled();

      leaseActive = true;
      resolveLease?.({
        client: client as unknown as CodexControlClient,
        release: Effect.sync(() => {
          leaseActive = false;
        }),
      });

      const pending = await startLoginPromise;
      expect(pending.status).toBe("pending");
      expect(client.startOAuthLogin).toHaveBeenCalledTimes(1);
    });
  });

  it("signs in Codex's own servers without F5's servers or their callback settings", async () => {
    const probe = vi.spyOn(ProviderAccountProbes, "assertOAuthPortAvailable").mockResolvedValue();
    const client = new FakeOauthClient();
    let capturedInput: CodexOauthClientAccessInput | undefined;

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub({
        oauthCallbackPort: 3118,
        oauthCallbackUrl: "https://callback.example.test/callback",
      }),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(true),
        acquireOauthClient: (input) =>
          Effect.sync(() => {
            capturedInput = input;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.void,
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const pending = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      expect(pending.status).toBe("pending");
      expect(probe).not.toHaveBeenCalled();
      expect(capturedInput?.mcpServers).toEqual({});
      expect(capturedInput?.mcpEffectiveConfigVersion).toBe(CODEX_ADMIN_HUB_CONFIG_VERSION);
      expect(capturedInput?.mcpOAuthCallbackPort).toBeUndefined();
      expect(capturedInput?.mcpOAuthCallbackUrl).toBeUndefined();
    });
    probe.mockRestore();
  });

  it("marks pending OAuth login failed when the control client exits", async () => {
    const client = new FakeOauthClient();
    const release = vi.fn();

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(true),
        acquireOauthClient: (_input) =>
          Effect.succeed({
            client: client as unknown as CodexControlClient,
            release: Effect.sync(release),
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const pending = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      expect(pending.status).toBe("pending");
      client.emit("closed", new Error("control exited"));

      await vi.waitFor(async () => {
        const status = await runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* manager.getStatus(request);
          }),
        );
        expect(status).toMatchObject({
          status: "failed",
          error: "Codex OAuth: control exited",
        });
      });
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores control client exits after OAuth completion is already processed", async () => {
    const client = new FakeOauthClient();
    const release = vi.fn();

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(true),
        acquireOauthClient: (_input) =>
          Effect.succeed({
            client: client as unknown as CodexControlClient,
            release: Effect.sync(release),
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const pending = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      expect(pending.status).toBe("pending");
      client.emit("notification", {
        method: "mcpServer/oauthLogin/completed",
        params: {
          name: request.serverName,
          success: true,
        },
      });

      await vi.waitFor(async () => {
        const status = await runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* manager.getStatus(request);
          }),
        );
        expect(status.status).toBe("completed");
      });

      client.emit("closed", new Error("late close"));

      const statusAfterClose = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );
      expect(statusAfterClose.status).toBe("completed");
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["success", "failure"] as const)(
    "preserves the closed status when callback preflight finishes with %s",
    async (outcome) => {
      const client = new FakeOauthClient();
      const release = vi.fn();
      const preflight = Promise.withResolvers<void>();
      const enteredPreflight = Promise.withResolvers<void>();
      vi.spyOn(OAuthCallbackPreflight, "preflightCodexOAuthCallback").mockImplementation(() => {
        enteredPreflight.resolve();
        return preflight.promise;
      });

      const dependencies = Layer.mergeAll(
        Layer.succeed(ProviderService, makeProviderServiceStub()),
        makeProjectMcpConfigServiceStub(),
        Layer.succeed(CodexMcpEventBus, {
          publishStatusUpdated: () => Effect.void,
          streamStatusUpdates: Stream.empty,
        }),
        Layer.succeed(CodexControlClientRegistry, {
          getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
          hasOauthLease: (_input) => Effect.succeed(true),
          acquireOauthClient: (_input) =>
            Effect.succeed({
              client: client as unknown as CodexControlClient,
              release: Effect.sync(release),
            }),
        }),
      );
      const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

      await withManagerRuntime(layer, async (runtime) => {
        const startPromise = runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* Effect.exit(manager.startLogin(request));
          }),
        );

        await enteredPreflight.promise;
        expect(client.startOAuthLogin).toHaveBeenCalledTimes(1);
        client.emit("closed", new Error("control exited during preflight"));

        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
        if (outcome === "success") {
          preflight.resolve();
        } else {
          preflight.reject(new Error("callback preflight failed"));
        }

        const result = await startPromise;
        expect(result).toMatchObject({
          _tag: "Success",
          value: {
            status: "failed",
            error: "Codex OAuth: control exited during preflight",
          },
        });
        expect(release).toHaveBeenCalledTimes(1);
      });
    },
  );

  it("expires stale pending status once the OAuth lease is gone", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexMcpSyncService, {
        getStatus: ({ projectId }) =>
          Effect.succeed({
            projectId,
            support: "supported" as const,
          }),
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const pending = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );
      expect(pending.status).toBe("pending");
      expect(client.startOAuthLogin).toHaveBeenCalledWith({
        name: request.serverName,
        timeoutSecs: CODEX_MCP_OAUTH_LOGIN_TIMEOUT_SEC,
      });

      leaseActive = false;

      const expired = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );
      expect(expired.status).toBe("failed");
      expect(expired.error).toContain("timed out");

      const retried = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );
      expect(retried.status).toBe("pending");
      expect(client.startOAuthLogin).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps a login that completes while the lease check is running", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;
    let completeDuringLeaseCheck = false;
    const published: unknown[] = [];

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: (payload) => Effect.sync(() => void published.push(payload)),
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexMcpSyncService, {
        getStatus: ({ projectId }) => Effect.succeed({ projectId, support: "supported" as const }),
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) =>
          Effect.promise(async () => {
            if (!completeDuringLeaseCheck) return leaseActive;
            // The login finishes (and releases its lease) while this check is in flight.
            client.emit("notification", {
              method: "mcpServer/oauthLogin/completed",
              params: { name: request.serverName, success: true },
            });
            await new Promise((resolve) => setTimeout(resolve, 20));
            return false;
          }),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      const pending = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );
      expect(pending.status).toBe("pending");

      completeDuringLeaseCheck = true;
      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );
      expect(status.status).toBe("completed");
      expect(status.error).toBeUndefined();
      const stored = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );
      expect(stored.status).toBe("completed");
    });
  });

  it("marks OAuth login completed before live MCP reload finishes", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        ProviderService,
        makeProviderServiceStub({
          reloadMcpConfigForProject: (_input) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  setTimeout(resolve, 100);
                }),
            ).pipe(Effect.as({ sessions: [] })),
        }),
      ),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      client.emit("notification", {
        method: "mcpServer/oauthLogin/completed",
        params: {
          name: request.serverName.toUpperCase(),
          success: true,
        },
      });

      await vi.waitFor(async () => {
        const status = await runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* manager.getStatus(request);
          }),
        );

        expect(status.status).toBe("completed");
      });
    });
  });

  it("reconciles a pending OAuth login from live MCP auth status", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      client.statuses = [
        {
          name: request.serverName,
          authStatus: "oAuth",
          startupStatus: "ready",
        },
      ];

      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );

      expect(status.status).toBe("completed");
      expect(leaseActive).toBe(false);
      expect(client.listenerCount("notification")).toBe(0);
    });
  });

  it("completes and publishes a pending login on its own when Codex never announces it", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;
    const published: unknown[] = [];

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: (payload) => Effect.sync(() => void published.push(payload)),
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );
      client.statuses = [{ name: request.serverName, authStatus: "oAuth", startupStatus: "ready" }];
      // No client reads the status; the manager's own reconciliation finishes it.
      await vi.waitFor(() => expect(published.length).toBeGreaterThan(0), { timeout: 8_000 });
      expect(leaseActive).toBe(false);
      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );
      expect(status.status).toBe("completed");
    });
  }, 15_000);

  it("does not complete pending OAuth login from stale failed auth status", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      client.statuses = [
        {
          name: request.serverName,
          authStatus: "oAuth",
          startupStatus: "failed",
          error: "OAuth token refresh failed: Failed to parse server response",
        },
      ];

      const status = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.getStatus(request);
        }),
      );

      expect(status.status).toBe("pending");
      expect(leaseActive).toBe(true);
      expect(client.listenerCount("notification")).toBe(1);
    });
  });

  it("throttles pending OAuth reconciliation polls", async () => {
    const client = new FakeOauthClient();
    let leaseActive = false;

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProviderService, makeProviderServiceStub()),
      makeProjectMcpConfigServiceStub(),
      Layer.succeed(CodexMcpEventBus, {
        publishStatusUpdated: () => Effect.void,
        streamStatusUpdates: Stream.empty,
      }),
      Layer.succeed(CodexControlClientRegistry, {
        getAdminClient: (_input) => Effect.die(new Error("unused in CodexOAuthManager tests")),
        hasOauthLease: (_input) => Effect.succeed(leaseActive),
        acquireOauthClient: (_input) =>
          Effect.sync(() => {
            leaseActive = true;
            return {
              client: client as unknown as CodexControlClient,
              release: Effect.sync(() => {
                leaseActive = false;
              }),
            };
          }),
      }),
    );
    const layer = CodexOAuthManagerLive.pipe(Layer.provide(dependencies));

    await withManagerRuntime(layer, async (runtime) => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* CodexOAuthManager;
          return yield* manager.startLogin(request);
        }),
      );

      const readStatus = () =>
        runtime.runPromise(
          Effect.gen(function* () {
            const manager = yield* CodexOAuthManager;
            return yield* manager.getStatus(request);
          }),
        );

      const first = await readStatus();
      const second = await readStatus();

      expect(first.status).toBe("pending");
      expect(second.status).toBe("pending");
      expect(client.listMcpServerStatus).toHaveBeenCalledTimes(1);
    });
  });
});
