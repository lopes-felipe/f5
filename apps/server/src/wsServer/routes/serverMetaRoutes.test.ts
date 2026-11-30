import { DEFAULT_SERVER_SETTINGS, ProjectId, WS_METHODS, type EditorId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Session } from "node:inspector/promises";
import { listProfileArtifacts } from "../../resources/profiling.ts";
import * as diskSpace from "../../storage/diskSpace.ts";

import { RouteRequestError } from "../../turnSubmissionErrors.ts";
import { OpenError, resolveAvailableEditorsForConfig } from "../../open.ts";
import { serverMetaRoutes } from "./serverMetaRoutes.ts";

const fakeWs = {} as WebSocket;

function makeRoutes(overrides?: {
  readonly logsDir?: string;
  readonly availableEditors?: Effect.Effect<ReadonlyArray<EditorId>>;
  readonly getProjectSkillSyncServiceIfReady?: Effect.Effect<Option.Option<never>>;
  readonly getInstance?: (id: string) => Effect.Effect<unknown>;
  readonly projects?: ReadonlyArray<{
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly deletedAt: string | null;
  }>;
}) {
  const projectId = ProjectId.make("project-1");
  return serverMetaRoutes({
    serverConfig: { logsDir: overrides?.logsDir } as never,
    resourceMonitor: {} as never,
    cwd: "/tmp",
    keybindingsConfigPath: "/tmp/keybindings.json",
    availableEditors: overrides?.availableEditors ?? Effect.succeed([]),
    sql: {} as SqlClient.SqlClient,
    clientDiagnosticsReporter: { report: () => Effect.void } as never,
    currentRuntimeReadiness: () => ({ phase: "ready" }) as never,
    keybindingsManager: {
      loadConfigState: Effect.succeed({ keybindings: [], customKeybindings: [], issues: [] }),
    } as never,
    providerAdvisoryProjection: { getProviders: Effect.succeed([]) } as never,
    providerInstanceRegistry: {
      getInstance: overrides?.getInstance ?? (() => Effect.void),
    } as never,
    providerRegistry: {} as never,
    providerUpdateAdvisor: {} as never,
    harnessValidation: {} as never,
    serverSettings: {
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    } as never,
    themeBackgrounds: { paths: async () => ({}) },
    projectionProjects: {
      getById: () =>
        Effect.succeed(
          Option.some({
            projectId,
            title: "Demo",
            workspaceRoot: "/tmp/nonexistent-project-settings-test",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          } as never),
        ),
    } as never,
    computerAutomationBroker: Option.none(),
    getProjectSkillSyncServiceIfReady:
      overrides?.getProjectSkillSyncServiceIfReady ?? Effect.succeed(Option.none()),
    runtime: Effect.succeed({
      orchestrationEngine: {
        getReadModel: () =>
          Effect.succeed({
            projects: overrides?.projects ?? [
              { id: projectId, workspaceRoot: "/tmp/repo", deletedAt: null },
            ],
          } as never),
      },
    }),
  });
}

describe("serverMetaRoutes", () => {
  it.skipIf(Boolean(process.versions.bun))(
    "discards a CPU capture when the requesting socket closes",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "f5-profile-close-"));
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1 });
      const free = vi.spyOn(diskSpace, "readVolumeStat").mockResolvedValue({
        device: 1,
        freeBytes: 4 * 1024 ** 3,
        totalBytes: 8 * 1024 ** 3,
      });
      const post = vi.spyOn(Session.prototype, "post");
      try {
        const routes = makeRoutes({ logsDir: directory });
        const capture = Effect.runPromiseExit(
          routes[WS_METHODS.serverCaptureCpuProfile](
            {
              _tag: WS_METHODS.serverCaptureCpuProfile,
              durationSeconds: 10,
            },
            socket as unknown as WebSocket,
          ),
        );
        await vi.waitFor(() =>
          expect(post.mock.calls.some(([command]) => String(command) === "Profiler.start")).toBe(
            true,
          ),
        );
        socket.emit("close");
        expect(Exit.isFailure(await capture)).toBe(true);
        expect(await listProfileArtifacts(directory)).toEqual([]);
      } finally {
        socket.emit("close");
        post.mockRestore();
        free.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  effectIt.effect("retries editor discovery on config calls after a timeout or error", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const routes = makeRoutes({
        availableEditors: resolveAvailableEditorsForConfig(
          Effect.suspend(() => {
            attempts++;
            if (attempts === 1) return Effect.never;
            if (attempts === 2) {
              return Effect.fail(new OpenError({ message: "Discovery unavailable" }));
            }
            return Effect.succeed(["vscode"] as const);
          }),
        ),
      });
      const config = routes[WS_METHODS.serverGetConfig](
        { _tag: WS_METHODS.serverGetConfig },
        fakeWs,
      );
      const first = yield* config.pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(first)).toMatchObject({ availableEditors: [] });
      expect(yield* config).toMatchObject({ availableEditors: [] });
      expect(yield* config).toMatchObject({ availableEditors: ["vscode"] });
    }),
  );
  it("returns empty skillScanWarnings for serverGetProjectSettings when skill sync is not ready", async () => {
    const routes = makeRoutes({
      getProjectSkillSyncServiceIfReady: Effect.succeed(Option.none()),
    });

    const result = (await Effect.runPromise(
      routes[WS_METHODS.serverGetProjectSettings](
        {
          _tag: WS_METHODS.serverGetProjectSettings,
          projectId: ProjectId.make("project-1"),
        },
        fakeWs,
      ),
    )) as { readonly skillScanWarnings: ReadonlyArray<unknown> };
    expect(result.skillScanWarnings).toEqual([]);
  });

  it("validates Codex capability and resolves projectRoot for serverTrustProviderHooks", async () => {
    const trustHooks = vi.fn(() => Effect.succeed({ trusted: ["hook-a"] } as never));
    const routes = makeRoutes({
      getInstance: (id) =>
        Effect.succeed(
          id === "codex-1"
            ? { instanceId: "codex-1", driverKind: "codex", trustHooks }
            : { instanceId: "claude-1", driverKind: "claudeAgent" },
        ),
    });

    const rejectedExit = await Effect.runPromiseExit(
      routes[WS_METHODS.serverTrustProviderHooks](
        {
          _tag: WS_METHODS.serverTrustProviderHooks,
          instanceId: "claude-1",
          hooks: [],
        } as never,
        fakeWs,
      ),
    );
    expect(Exit.isFailure(rejectedExit)).toBe(true);
    if (Exit.isFailure(rejectedExit)) {
      const error = Cause.squash(rejectedExit.cause);
      expect(error).toBeInstanceOf(RouteRequestError);
      expect((error as RouteRequestError).message).toBe(
        "Hook approval is only available for a configured Codex provider.",
      );
    }

    const result = await Effect.runPromise(
      routes[WS_METHODS.serverTrustProviderHooks](
        {
          _tag: WS_METHODS.serverTrustProviderHooks,
          instanceId: "codex-1",
          projectId: ProjectId.make("project-1"),
          hooks: [{ id: "hook-a" }],
        } as never,
        fakeWs,
      ),
    );
    expect(trustHooks).toHaveBeenCalledWith({
      projectRoot: "/tmp/repo",
      hooks: [{ id: "hook-a" }],
    });
    expect(result).toEqual({ trusted: ["hook-a"] });
  });
});
