import { generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { get } from "node:http";
import { MAX_QUEUED_TURNS_PER_THREAD, OrchestrationCommand, WS_METHODS } from "@t3tools/contracts";
import { MOBILE_CLOSE, MobileShell, type MobilePairingCode } from "@t3tools/contracts/mobile/v1";
import { derivePendingApprovals } from "@t3tools/shared/pendingApprovals";
import { Effect, Layer, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  connectAndAwaitWelcome,
  createWsServerTestHarness,
  sendRequest,
} from "../wsServer.testHarness.ts";
import { createServer } from "../wsServer.ts";
import { pendingApprovalActivities } from "../orchestration/pendingApprovals.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ProviderTurnDeliveryError } from "../provider/Errors.ts";
import { signApnsToken } from "./apnsClient.ts";
import { makeMobileAuth } from "./mobileAuth.ts";

vi.mock(import("./mobileAuth.ts"), async (load) => {
  const original = await load();
  return {
    ...original,
    makeMobileAuth: (active, now) => {
      if (now || !process.env.F5_MOBILE_FIXTURE_INFO) return original.makeMobileAuth(active, now);
      // The external simulator driver can spend over five minutes starting up.
      // Slow only the isolated fixture's auth clock, leaving expiry tests real.
      const wallStart = Date.now();
      const started = performance.now();
      return original.makeMobileAuth(
        active,
        () => wallStart + Math.floor((performance.now() - started) / 3),
      );
    },
  };
});

const threadId = "mobile-fixture-thread";
const requestId = "mobile-fixture-approval";
const questionId = "mobile-fixture-question";
const address = process.env.F5_MOBILE_FIXTURE_ADDRESS ?? "127.0.0.1";
const identityFile = process.env.F5_MOBILE_FIXTURE_INFO;
// CI starts this fixture before installing the app and starting Maestro's driver.
const simulatorWaitMs = 15 * 60_000;
const mainToken = "desktop-only-fixture-token";

function port(
  server: Awaited<ReturnType<ReturnType<typeof createWsServerTestHarness>["createTestServer"]>>,
) {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected a TCP server");
  return addr.port;
}

function readFrame(ws: WebSocket, accepts: (frame: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", listener);
      reject(new Error("Timed out waiting for mobile frame"));
    }, 5000);
    function listener(raw: Buffer) {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (!accepts(frame)) return;
      clearTimeout(timer);
      ws.off("message", listener);
      resolve(frame);
    }
    ws.on("message", listener);
  });
}

describe("Phone access", () => {
  const h = createWsServerTestHarness();

  async function fixture(
    largeTranscript = false,
    providerLayer?: Layer.Layer<ProviderService, never>,
  ) {
    const ready = Promise.withResolvers<OrchestrationEngineShape>();
    const progress = (stage: string) => {
      if (identityFile) console.info("[phone fixture]", stage);
    };
    progress("Starting server");
    const cwd = h.makeTempDir("f5-phone-project-");
    h.server = await h.createTestServer({
      cwd,
      authToken: mainToken,
      ...(providerLayer && { providerLayer }),
      createServerFactory: () =>
        createServer({
          detectMobileInterface: async () => ({ address, detection: "cli" }),
          onOrchestrationReady: ready.resolve,
        }),
    });
    const mainPort = port(h.server);
    // The server starts listening before the runtime is ready. Keep cold startup
    // and fixture creation outside the desktop socket's welcome deadline.
    progress("Listening, waiting for orchestration");
    const engine = await ready.promise;
    progress("Seeding conversation");
    const createdAt = new Date().toISOString();
    const projectId = "mobile-fixture-project";
    for (const command of [
      {
        type: "project.create",
        projectId,
        title: "Phone access fixture",
        workspaceRoot: cwd,
        defaultModel: "gpt-5-codex",
      },
      {
        type: "thread.create",
        projectId,
        threadId,
        title: "Review test change",
        model: "gpt-5-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
      {
        type: "thread.activity.append",
        threadId,
        activity: {
          id: "mobile-approval-activity",
          turnId: null,
          createdAt,
          tone: "approval",
          kind: "approval.requested",
          summary: "Allow fixture command?",
          payload: {
            requestId,
            requestKind: "command",
            detail: "Fixture command",
            presentation: {
              defaultToNo: true,
              description: "Review the command",
              decisionReason: "Confirmation required",
            },
          },
        },
      },
      {
        type: "thread.activity.append",
        threadId,
        activity: {
          id: "mobile-input-activity",
          turnId: null,
          createdAt,
          tone: "info",
          kind: "user-input.requested",
          summary: "Answer fixture question",
          payload: {
            requestId: questionId,
            blocking: false,
            questions: [{ id: "target", header: "Target", question: "Which target?", options: [] }],
          },
        },
      },
      ...["page-v1", "page-v2"].map((id, index) => ({
        type: "thread.activity.append",
        threadId,
        activity: {
          id: "mobile-" + id,
          turnId: null,
          createdAt,
          tone: "tool",
          kind: "htmlRender",
          summary: "Trip plan",
          payload: {
            htmlRender: {
              attachmentId: id,
              title: "Trip plan",
              height: 300,
              ...(index ? { replaces: "page-v1" } : {}),
            },
          },
        },
      })),
    ]) {
      const parsed = Schema.decodeUnknownSync(OrchestrationCommand)({
        ...command,
        commandId: "mobile-command-" + (command.activity?.id ?? command.type),
        createdAt,
      });
      await Effect.runPromise(engine.dispatch(parsed));
    }
    if (largeTranscript) {
      for (let index = 0; index < 20; index++) {
        await Effect.runPromise(
          engine.dispatch(
            Schema.decodeUnknownSync(OrchestrationCommand)({
              type: "thread.message.assistant.delta",
              commandId: "large-mobile-delta-" + index,
              threadId,
              messageId: "large-mobile-message",
              delta: "x".repeat(64 * 1024),
              createdAt,
            }),
          ),
        );
      }
    }
    progress("Connecting desktop");
    const [desktop] = await connectAndAwaitWelcome(mainPort, mainToken);
    h.connections.push(desktop);
    progress("Enabling phone access");
    const enabled = await sendRequest(desktop, WS_METHODS.mobileAccessSetEnabled, {
      enabled: true,
    });
    expect(enabled.result).toMatchObject({ state: "listening", address });
    const code = await sendRequest(desktop, WS_METHODS.mobileAccessCreatePairingCode, {});
    expect(code.error).toBeUndefined();
    const pairing = code.result as MobilePairingCode;
    const origin = new URL(pairing.url).searchParams.get("o")!;
    return { desktop, mainPort, pairing, origin, engine };
  }

  it("pairs and resolves a pre-existing decision over the isolated mobile listener", async () => {
    const { desktop, mainPort, pairing, origin, engine } = await fixture(true);
    expect(
      (
        await sendRequest(desktop, WS_METHODS.serverUpdateSettings, {
          mobileAccess: { port: 37731 },
        })
      ).error?.message,
    ).toContain("dedicated settings controls");
    async function expectPendingApprovalIds(ids: readonly string[]) {
      const model = await Effect.runPromise(engine.getReadModel());
      const thread = model.threads.find((entry) => entry.id === threadId);
      expect(thread).toBeDefined();
      const serverIds = pendingApprovalActivities(thread!).map(
        ({ payload }) => (payload as { requestId: string }).requestId,
      );
      // The web session logic re-exports this shared derivation.
      expect(
        derivePendingApprovals(thread!.activities).map((approval) => approval.requestId),
      ).toEqual(serverIds);
      expect(serverIds).toEqual(ids);
    }
    await expectPendingApprovalIds([requestId]);
    const request = (path: string, init?: RequestInit) => fetch(origin + path, init);
    expect((await request("/")).status).toBe(404);
    expect((await request("/api/assets")).status).toBe(404);
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      get(origin + "/mobile/v1/status", { headers: { Host: "wrong.invalid" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    expect(wrongHost).toBe(403);
    expect(
      (
        await request("/mobile/v1/bootstrap?token=" + mainToken, {
          headers: { Cookie: "token=" + mainToken },
        })
      ).status,
    ).toBe(401);
    expect(
      (await request("/mobile/v1/bootstrap", { headers: { Authorization: "Bearer " + mainToken } }))
        .status,
    ).toBe(401);

    const exchange = (code = pairing.code) =>
      request("/mobile/v1/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          deviceName: "iPhone test",
          platform: "ios",
          appVersion: "0.1.0",
          bundleId: "io.github.lopesfelipe.f5.mobile",
        }),
      });
    const results = await Promise.all([exchange(), exchange()]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 401]);
    const pair = (await results.find((response) => response.ok)!.json()) as {
      deviceId: string;
      deviceToken: string;
      serverId: string;
    };
    const headers = { Authorization: "Bearer " + pair.deviceToken };
    expect(
      (
        await fetch("http://127.0.0.1:" + mainPort + "/auth/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: pair.deviceToken }),
        })
      ).ok,
    ).toBe(false);
    const bootstrap = (await (await request("/mobile/v1/bootstrap", { headers })).json()) as {
      backendIncarnation: string;
    };
    expect((await request("/mobile/v1/shell?incarnation=old", { headers })).status).toBe(409);
    const shellUrl = "/mobile/v1/shell?incarnation=" + bootstrap.backendIncarnation;
    const response = await request(shellUrl, { headers });
    expect(response.headers.get("Content-Encoding")).toBe("gzip");
    expect(response.headers.get("X-F5-Shell-Gzip-Bytes")).toBe(
      response.headers.get("Content-Length"),
    );
    const read = Schema.decodeUnknownSync(MobileShell);
    expect(
      read(await response.json()).threads.find((thread) => thread.id === threadId)?.attention,
    ).toMatchObject({
      pendingApprovalRequestIds: [requestId],
      pendingInputRequestIds: [questionId],
    });
    expect(JSON.stringify(read(await (await request(shellUrl, { headers })).json()))).not.toContain(
      "workspaceRoot",
    );

    const endpoint = origin.replace("http", "ws") + "/mobile/v1/socket?mobileApi=";
    for (const invalid of [0, 2]) {
      const socket = new WebSocket(endpoint + invalid, { headers });
      expect((await once(socket, "close"))[0]).toBe(MOBILE_CLOSE.upgradeRequired);
    }
    const socket = new WebSocket(endpoint + 1, { headers });
    h.connections.push(socket);
    expect(
      (await readFrame(socket, (frame) => frame.channel === "mobile.welcome")).body,
    ).toMatchObject({ serverId: pair.serverId });
    let id = 0;
    function rpc(method: string, body: object, peer = socket) {
      const key = String(++id);
      const reply = readFrame(peer, (frame) => frame.id === key);
      peer.send(JSON.stringify({ id: key, method, body }));
      return reply;
    }
    expect(await rpc("orchestration.dispatchCommand", {})).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    for (const [method, body] of [
      [WS_METHODS.serverGetResourceUsage, { view: "summary" }],
      [WS_METHODS.serverCaptureCpuProfile, { durationSeconds: 10 }],
      [WS_METHODS.serverListProfileArtifacts, {}],
    ] as const) {
      expect(await rpc(method, body)).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
    expect(await rpc("subscribe", { selectedThreadId: threadId })).toMatchObject({
      ok: true,
      body: { snapshotRequired: true },
    });
    const setRuntime = (runtimeMode: string) =>
      Effect.runPromise(
        engine.dispatch(
          Schema.decodeUnknownSync(OrchestrationCommand)({
            type: "thread.runtime-mode.set",
            commandId: "mobile-fixture-mode-" + runtimeMode,
            threadId,
            runtimeMode,
            createdAt: new Date().toISOString(),
          }),
        ),
      );
    await setRuntime("full-access");
    for (const [id, kind, title] of [
      ["commandless", "tool.started", "Ran command"],
      ["monitor", "tool.updated", "Monitor build"],
    ] as const) {
      await Effect.runPromise(
        engine.dispatch(
          Schema.decodeUnknownSync(OrchestrationCommand)({
            type: "thread.activity.append",
            threadId,
            commandId: "mobile-command-" + id,
            createdAt: new Date().toISOString(),
            activity: {
              id,
              turnId: null,
              createdAt: new Date().toISOString(),
              tone: "tool",
              kind,
              summary: title,
              payload: {
                itemType: "command_execution",
                providerItemId: id,
                status: "inProgress",
                title,
              },
            },
          }),
        ),
      );
    }
    expect(await rpc("getWorkflows", {})).toMatchObject({ ok: true, body: { workflows: [] } });
    expect(
      await rpc("retryWorkflow", {
        workflowId: "missing-workflow",
        kind: "planning",
        updatedAt: new Date().toISOString(),
      }),
    ).toMatchObject({ ok: false, error: { code: "stale-action" } });
    const tail = await rpc("getThreadTail", { threadId, messageLimit: 50, additiveField: true });
    expect(tail).toMatchObject({
      ok: true,
      body: {
        replyRevision: expect.any(String),
        activity: expect.arrayContaining([
          expect.objectContaining({
            id: "commandless",
            kind: "tool.started",
            summary: "Running command",
          }),
          expect.objectContaining({
            id: "monitor",
            kind: "tool.started",
            summary: "Monitor build",
          }),
        ]),
        approvals: [
          {
            requestId,
            decisions: ["decline", "accept", "cancel"],
            defaultToNo: true,
            description: "Review the command",
            decisionReason: "Confirmation required",
          },
        ],
        messages: [
          { messageId: "large-mobile-message", text: expect.stringContaining("Open on the host") },
        ],
      },
    });
    // Only the newest version of a page reaches the phone, which fetches it by id.
    const pages = (
      tail as { body: { activity: Array<{ kind: string; htmlRender?: unknown }> } }
    ).body.activity.filter((entry) => entry.kind === "htmlRender");
    expect(pages).toEqual([
      expect.objectContaining({
        htmlRender: { attachmentId: "page-v2", title: "Trip plan", height: 300 },
      }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(tail))).toBeLessThan(1024 * 1024);
    const reply = {
      threadId,
      messageId: "mobile-text-message",
      submissionId: "mobile-text-submission",
      createdAt: new Date().toISOString(),
      replyRevision: (tail.body as { replyRevision: string }).replyRevision,
      text: "/api/v1/users and $20 are plain text",
      intent: "auto",
    };
    const receiptKey = { threadId, submissionId: reply.submissionId, messageId: reply.messageId };
    expect(await rpc("submissionStatus", receiptKey)).toMatchObject({
      ok: true,
      body: { disposition: "unknown" },
    });
    expect(await rpc("submitReply", { ...reply, text: "/plan" })).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "desktop-composer" },
    });
    expect(
      await rpc("submitReply", { ...reply, intent: "steer", observedTurnId: "old-turn" }),
    ).toMatchObject({ ok: true, body: { disposition: "rejected", reason: "stale-turn" } });
    const queue = await sendRequest(desktop, WS_METHODS.nextTurnQueueList, { threadId });
    const pause = await sendRequest(desktop, WS_METHODS.nextTurnQueueSetPaused, {
      threadId,
      paused: true,
      expectedRevision: (queue.result as { revision: number }).revision,
    });
    expect(pause.result).toMatchObject({ paused: true });
    const duplicates = await Promise.all([rpc("submitReply", reply), rpc("submitReply", reply)]);
    for (const response of duplicates) {
      expect(response).toMatchObject({ ok: true, body: { disposition: "paused" } });
    }
    expect(await rpc("submissionStatus", receiptKey)).toMatchObject({
      ok: true,
      body: { disposition: "paused" },
    });
    expect(
      await rpc("submissionStatus", { ...receiptKey, threadId: "another-thread" }),
    ).toMatchObject({ ok: true, body: { disposition: "unknown" } });
    expect(await rpc("submitReply", { ...reply, text: "Different message" })).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "id-conflict" },
    });
    const queued = (await sendRequest(desktop, WS_METHODS.nextTurnQueueList, { threadId }))
      .result as {
      paused: boolean;
      items: { submissionId: string }[];
    };
    expect(queued.paused).toBe(true);
    expect(queued.items.map((entry) => entry.submissionId)).toEqual([reply.submissionId]);
    const extra = (index: number) => ({
      ...reply,
      submissionId: "mobile-fill-" + index,
      messageId: "message-fill-" + index,
      text: "$HOME is empty",
      intent: "queue-tail",
    });
    for (let index = 1; index < MAX_QUEUED_TURNS_PER_THREAD; index++) {
      expect(await rpc("submitReply", extra(index))).toMatchObject({
        ok: true,
        body: { disposition: "paused" },
      });
    }
    const explicitQueue = await sendRequest(desktop, WS_METHODS.nextTurnQueueList, { threadId });
    expect(explicitQueue.result).toMatchObject({
      paused: true,
      items: [
        { submissionId: reply.submissionId },
        ...Array.from({ length: MAX_QUEUED_TURNS_PER_THREAD - 1 }, (_, index) => ({
          submissionId: extra(index + 1).submissionId,
        })),
      ],
    });
    expect(await rpc("submitReply", extra(MAX_QUEUED_TURNS_PER_THREAD))).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "queue-full" },
    });
    await setRuntime("approval-required");
    expect(await rpc("submitReply", reply)).toMatchObject({
      ok: true,
      body: { disposition: "paused" },
    });
    expect(
      await rpc("submitReply", {
        ...reply,
        submissionId: "stale-reply-submission",
        messageId: "stale-reply-message",
      }),
    ).toMatchObject({ ok: true, body: { disposition: "rejected", reason: "stale-defaults" } });
    const pausedQueue = await rpc("getQueue", { threadId });
    expect(pausedQueue).toMatchObject({ ok: true, body: { paused: true, canResume: true } });
    const { revision, items } = pausedQueue.body as {
      revision: number;
      items: { itemId: string; updatedAt: string }[];
    };
    const item = items.at(-1)!;
    expect(
      await rpc("updateQueue", {
        threadId,
        revision,
        change: {
          action: "edit",
          itemId: item.itemId,
          updatedAt: item.updatedAt,
          text: "Updated from phone",
        },
      }),
    ).toMatchObject({
      ok: true,
      body: {
        paused: true,
        items: expect.arrayContaining([
          expect.objectContaining({ itemId: item.itemId, text: "Updated from phone" }),
        ]),
      },
    });
    expect(
      await rpc("updateQueue", {
        threadId,
        revision,
        change: { action: "pause", paused: false },
      }),
    ).toMatchObject({ ok: false, error: { code: "stale-action" } });
    const refreshed = await rpc("getQueue", { threadId });
    expect(
      await rpc("updateQueue", {
        threadId,
        revision: (refreshed.body as { revision: number }).revision,
        change: { action: "pause", paused: false },
      }),
    ).toMatchObject({ ok: true, body: { paused: false } });
    await expect
      .poll(() => rpc("submissionStatus", receiptKey), { timeout: 10_000 })
      .toMatchObject({
        ok: true,
        body: { disposition: "rejected", reason: "stale-defaults" },
      });
    const currentThread = (await Effect.runPromise(engine.getReadModel())).threads.find(
      ({ id }) => id === threadId,
    );
    expect(currentThread?.runtimeMode).toBe("approval-required");
    expect(currentThread?.messages.some(({ id }) => id === reply.messageId)).toBe(false);
    const registration = {
      pushToken: "a".repeat(64),
      bundleId: "io.github.lopesfelipe.f5.mobile",
      environment: "production",
    };
    expect(await rpc("registerPush", registration)).toMatchObject({ ok: true });
    const secondCode = (await sendRequest(desktop, WS_METHODS.mobileAccessCreatePairingCode, {}))
      .result as MobilePairingCode;
    const otherDevice = (await (await exchange(secondCode.code)).json()) as typeof pair;
    const otherHeaders = { Authorization: "Bearer " + otherDevice.deviceToken };
    const otherSocket = new WebSocket(endpoint + 1, { headers: otherHeaders });
    h.connections.push(otherSocket);
    await readFrame(otherSocket, (frame) => frame.channel === "mobile.welcome");
    expect(await rpc("registerPush", registration, otherSocket)).toMatchObject({ ok: true });
    expect((await sendRequest(desktop, WS_METHODS.mobileAccessListDevices, {})).result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deviceId: pair.deviceId, pushRegistered: false }),
        expect.objectContaining({ deviceId: otherDevice.deviceId, pushRegistered: true }),
      ]),
    );
    expect(await rpc("unregisterPush", {}, otherSocket)).toMatchObject({ ok: true });
    expect((await sendRequest(desktop, WS_METHODS.mobileAccessListDevices, {})).result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deviceId: otherDevice.deviceId,
          pushRegistered: false,
        }),
      ]),
    );
    const upload = await request("/mobile/v1/attachments/uploads?threadId=" + threadId, {
      method: "POST",
      headers: { ...headers, "X-F5-File-Name": "fixture.txt", "Content-Type": "text/plain" },
      body: "phone attachment",
    });
    expect(upload.status).toBe(201);
    const { uploadId } = (await upload.json()) as { uploadId: string };
    const preview = "/mobile/v1/attachments/uploads/" + uploadId;
    expect((await request(preview, { headers, method: "HEAD" })).status).toBe(200);
    expect((await request(preview, { headers: otherHeaders })).status).toBe(404);
    expect((await request("/mobile/v1/attachments/.uploads/" + uploadId, { headers })).status).toBe(
      404,
    );
    const race = await Promise.all([
      rpc("respondToApproval", { threadId, requestId, decision: "accept" }),
      rpc("respondToApproval", { threadId, requestId, decision: "accept" }),
    ]);
    expect(race.filter((result) => result.ok)).toHaveLength(1);
    expect(race.find((result) => !result.ok)).toMatchObject({ error: { code: "stale-action" } });
    const next = read(await (await request(shellUrl, { headers })).json());
    expect(
      next.threads.find((thread) => thread.id === threadId)?.attention.pendingApprovalRequestIds,
    ).toEqual([]);
    await expectPendingApprovalIds([]);
    expect(await rpc("dismissQuestion", { threadId, requestId: questionId })).toMatchObject({
      ok: true,
    });
    const afterDismiss = await rpc("getThreadTail", { threadId, messageLimit: 50 });
    expect(afterDismiss).toMatchObject({ ok: true, body: { pendingInputs: [] } });
    const projectId = currentThread!.projectId;
    const workflowId = "mobile-archived-workflow";
    const model = { provider: "codex", model: "gpt-5-codex" };
    for (const command of [
      {
        type: "thread.create",
        projectId,
        threadId: "mobile-workflow-partner",
        title: "Partner",
        model: model.model,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
      {
        type: "project.workflow.create",
        projectId,
        workflowId,
        title: "Mobile archive",
        slug: "mobile-archive",
        requirementPrompt: "Plan",
        plansDirectory: "/tmp",
        authorThreadIdA: threadId,
        authorThreadIdB: "mobile-workflow-partner",
        branchA: model,
        branchB: model,
        merge: model,
        selfReviewEnabled: false,
      },
      { type: "project.workflow.archive", projectId, workflowId, workflowKind: "planning" },
    ]) {
      await Effect.runPromise(
        engine.dispatch(
          Schema.decodeUnknownSync(OrchestrationCommand)({
            ...command,
            commandId: "mobile-" + command.type,
            createdAt: new Date().toISOString(),
          }),
        ),
      );
    }
    const archivedTail = await rpc("getThreadTail", { threadId, messageLimit: 50 });
    expect(archivedTail.ok).toBe(true);
    expect(archivedTail.body).not.toHaveProperty("replyRevision");
    expect(
      await rpc("submitReply", {
        ...reply,
        submissionId: "archived-workflow-submission",
        messageId: "archived-workflow-message",
      }),
    ).toMatchObject({ ok: true, body: { disposition: "rejected", reason: "thread-unavailable" } });
    const disabled = once(socket, "close");
    await sendRequest(desktop, WS_METHODS.mobileAccessSetEnabled, { enabled: false });
    expect((await disabled)[0]).toBe(MOBILE_CLOSE.disabled);
    expect(
      (await sendRequest(desktop, WS_METHODS.mobileAccessSetEnabled, { enabled: true })).result,
    ).toMatchObject({ state: "listening", port: Number(new URL(origin).port) });
    expect((await request(shellUrl, { headers })).status).toBe(200);
    const secondSocket = new WebSocket(endpoint + 1, { headers });
    h.connections.push(secondSocket);
    await readFrame(secondSocket, (frame) => frame.channel === "mobile.welcome");
    const revoked = once(secondSocket, "close");
    await sendRequest(desktop, WS_METHODS.mobileAccessRevokeDevice, { deviceId: pair.deviceId });
    expect((await revoked)[0]).toBe(MOBILE_CLOSE.revoked);
    expect((await request(shellUrl, { headers })).status).toBe(401);
  }, 30_000);

  it("starts a local project conversation once and rejects stale defaults", async () => {
    const sends: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
    const { pairing, origin, engine } = await fixture(
      false,
      Layer.succeed(ProviderService, h.makeTurnCapturingProviderService(sends)),
    );
    const pair = await fetch(origin + "/mobile/v1/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: pairing.code,
        deviceName: "New conversation fixture",
        platform: "ios",
        appVersion: "0.1.0",
        bundleId: "io.github.lopesfelipe.f5.mobile",
      }),
    });
    expect(pair.ok).toBe(true);
    const { deviceToken } = (await pair.json()) as { deviceToken: string };
    const socket = new WebSocket(origin.replace("http", "ws") + "/mobile/v1/socket?mobileApi=1", {
      headers: { Authorization: "Bearer " + deviceToken },
    });
    h.connections.push(socket);
    await readFrame(socket, (frame) => frame.channel === "mobile.welcome");
    let id = 0;
    function rpc(method: string, body: object) {
      const key = String(++id);
      const reply = readFrame(socket, (frame) => frame.id === key);
      socket.send(JSON.stringify({ id: key, method, body }));
      return reply;
    }
    const projectId = "mobile-fixture-project";
    const reply = await rpc("getNewConversationDefaults", { projectId });
    expect(reply).toMatchObject({ ok: true, body: { revision: expect.any(String) } });
    const preferences = await rpc("getDevicePreferences", {});
    expect(preferences).toMatchObject({
      ok: true,
      body: {
        name: "New conversation fixture",
        notifications: { completed: false, previews: false },
      },
    });
    const previous = (preferences.body as { notifications: Record<string, boolean> }).notifications;
    expect(await rpc("setNotificationPrefs", { ...previous, completed: true })).toMatchObject({
      ok: true,
    });
    expect(await rpc("renameDevice", { name: "My phone" })).toMatchObject({ ok: true });
    expect(await rpc("getDevicePreferences", {})).toMatchObject({
      ok: true,
      body: {
        name: "My phone",
        notifications: { completed: true, previews: false },
      },
    });
    const attempt = {
      threadId: "new-mobile-thread",
      messageId: "new-mobile-message",
      submissionId: "new-mobile-submission",
      text: "Write a short example.",
      projectId,
      createdAt: new Date().toISOString(),
      defaultsRevision: (reply.body as { revision: string }).revision,
    };
    expect(await rpc("startConversation", { ...attempt, defaultsRevision: "old" })).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "stale-defaults" },
    });
    for (const response of await Promise.all([
      rpc("startConversation", attempt),
      rpc("startConversation", attempt),
    ])) {
      expect(response).toMatchObject({ ok: true, body: { disposition: "started" } });
    }
    expect(
      await rpc("submissionStatus", {
        threadId: attempt.threadId,
        messageId: attempt.messageId,
        submissionId: attempt.submissionId,
      }),
    ).toMatchObject({ ok: true, body: { disposition: "started" } });
    const model = await Effect.runPromise(engine.getReadModel());
    const thread = model.threads.find(({ id }) => id === attempt.threadId);
    expect(thread).toMatchObject({ projectId, worktreePath: null });
    expect(thread?.messages.filter(({ id }) => id === attempt.messageId)).toHaveLength(1);
    await expect.poll(() => sends.length).toBe(1);
  }, 15_000);

  it("steers only the observed active turn and delivers it once across retries", async () => {
    const sends: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
    const capture = h.makeTurnCapturingProviderService(sends);
    const { desktop, pairing, origin, engine } = await fixture(
      false,
      Layer.succeed(ProviderService, {
        ...capture,
        sendTurn: (input) =>
          input.expectedTurnId === "mobile-replacement-turn"
            ? Effect.fail(
                new ProviderTurnDeliveryError({
                  certainty: "not_sent",
                  retryable: false,
                  detail: "Turn ended.",
                }),
              )
            : capture.sendTurn(input),
      }),
    );
    const response = await fetch(origin + "/mobile/v1/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: pairing.code,
        deviceName: "Steering fixture",
        platform: "ios",
        appVersion: "0.1.0",
        bundleId: "io.github.lopesfelipe.f5.mobile",
      }),
    });
    expect(response.ok).toBe(true);
    const { deviceToken } = (await response.json()) as { deviceToken: string };
    const socket = new WebSocket(origin.replace("http", "ws") + "/mobile/v1/socket?mobileApi=1", {
      headers: { Authorization: "Bearer " + deviceToken },
    });
    h.connections.push(socket);
    await readFrame(socket, (frame) => frame.channel === "mobile.welcome");
    let id = 0;
    function rpc(method: string, body: object) {
      const key = String(++id);
      const reply = readFrame(socket, (frame) => frame.id === key);
      socket.send(JSON.stringify({ id: key, method, body }));
      return reply;
    }

    const createdAt = new Date().toISOString();
    async function setActiveTurn(activeTurnId: string) {
      await Effect.runPromise(
        engine.dispatch(
          Schema.decodeUnknownSync(OrchestrationCommand)({
            type: "thread.session.set",
            commandId: "mobile-session-" + activeTurnId,
            threadId,
            createdAt,
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId,
              lastError: null,
              updatedAt: createdAt,
              capabilities: {
                generation: 1,
                discovery: "static",
                checkedAt: createdAt,
                actions: [{ action: "steer", supported: true }],
              },
            },
          }),
        ),
      );
    }
    await setActiveTurn("mobile-running-turn");
    expect(await rpc("getThreadShells", { threadIds: [threadId] })).toMatchObject({
      ok: true,
      body: { threads: [{ steerTurnId: "mobile-running-turn" }] },
    });
    const tail = await rpc("getThreadTail", { threadId, messageLimit: 50 });
    expect(tail.body).toHaveProperty("replyImageLimits.maxCount", 20);
    const uploadPhoto = async (draftThreadId: string) => {
      const uploaded = await fetch(
        origin + "/mobile/v1/attachments/uploads?threadId=" + draftThreadId,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + deviceToken,
            "Content-Type": "image/jpeg",
            "X-F5-File-Name": "photo.jpg",
          },
          body: Uint8Array.of(0xff, 0xd8, 0xff, 0xd9),
        },
      );
      expect(uploaded.status).toBe(201);
      const { uploadId } = (await uploaded.json()) as { uploadId: string };
      return { type: "upload", uploadId };
    };
    const reply = {
      threadId,
      submissionId: "mobile-steer-submission",
      messageId: "mobile-steer-message",
      text: "Use the smaller example.",
      intent: "steer",
      observedTurnId: "mobile-running-turn",
      replyRevision: (tail.body as { replyRevision: string }).replyRevision,
      createdAt,
    };
    expect(
      await rpc("submitReply", { ...reply, attachments: [await uploadPhoto("other-thread")] }),
    ).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "image-unavailable" },
    });
    const withPhoto = { ...reply, attachments: [await uploadPhoto(threadId)] };
    expect(await rpc("submitReply", withPhoto)).toMatchObject({
      ok: true,
      body: { disposition: "steered" },
    });
    await setActiveTurn("mobile-new-turn");
    expect(await rpc("submitReply", withPhoto)).toMatchObject({
      ok: true,
      body: { disposition: "steered" },
    });
    expect(
      await rpc("submitReply", {
        ...reply,
        submissionId: "mobile-stale-steer-submission",
        messageId: "mobile-stale-steer-message",
      }),
    ).toMatchObject({ ok: true, body: { disposition: "rejected", reason: "stale-turn" } });

    async function setPaused(paused: boolean) {
      const queue = await sendRequest(desktop, WS_METHODS.nextTurnQueueList, { threadId });
      const result = await sendRequest(desktop, WS_METHODS.nextTurnQueueSetPaused, {
        threadId,
        paused,
        expectedRevision: (queue.result as { revision: number }).revision,
      });
      expect(result.result).toMatchObject({ paused });
    }
    const held = {
      threadId,
      submissionId: "mobile-held-steer-submission",
      messageId: "mobile-held-steer-message",
    };
    await setPaused(true);
    expect(
      await rpc("submitReply", { ...reply, ...held, observedTurnId: "mobile-new-turn" }),
    ).toMatchObject({ ok: true, body: { disposition: "rejected", reason: "queue-paused" } });
    await setActiveTurn("mobile-replacement-turn");
    await setPaused(false);
    expect(await rpc("submissionStatus", held)).toMatchObject({
      ok: true,
      body: { disposition: "unknown" },
    });
    expect(
      await rpc("submitReply", { ...reply, ...held, observedTurnId: "mobile-replacement-turn" }),
    ).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "stale-turn" },
    });
    expect(await rpc("submissionStatus", held)).toMatchObject({
      ok: true,
      body: { disposition: "rejected", reason: "stale-turn" },
    });
    const queue = await sendRequest(desktop, WS_METHODS.nextTurnQueueList, { threadId });
    expect(queue.result).toMatchObject({ items: [] });
    expect(sends).toEqual([
      expect.objectContaining({
        expectedTurnId: "mobile-running-turn",
        attachments: [expect.objectContaining({ type: "image", mimeType: "image/jpeg" })],
      }),
    ]);
  }, 15_000);

  it.skipIf(!identityFile)(
    "serves a paired approval fixture for the iOS simulator",
    async () => {
      // A provider that accepts turns without running an agent, so replies and new
      // conversations from the phone start real turns on the host.
      const sends: Array<Parameters<ProviderServiceShape["sendTurn"]>[0]> = [];
      const { pairing, engine, origin } = await fixture(
        false,
        Layer.succeed(ProviderService, h.makeTurnCapturingProviderService(sends)),
      );
      const readModel = () => Effect.runPromise(engine.getReadModel());
      type Model = Awaited<ReturnType<typeof readModel>>;
      const fixtureThread = (model: Model) => model.threads.find(({ id }) => id === threadId);
      const hasQuestion = (model: Model) =>
        fixtureThread(model)?.pendingUserInputs?.some(
          ({ requestId }) => requestId === questionId,
        ) ?? false;
      const userMessage = (model: Model, text: string, thread?: string) =>
        model.threads.some(
          (entry) =>
            (thread === undefined ? entry.id !== threadId : entry.id === thread) &&
            entry.messages.some((message) => message.role === "user" && message.text === text),
        );
      expect(hasQuestion(await readModel())).toBe(true);
      await writeFile(identityFile!, JSON.stringify({ origin, code: pairing.code }), {
        mode: 0o600,
      });
      // Typed by .maestro/flows/reply.yml and new-conversation.yml; keep them in step.
      const replyText = "Fixture reply from iPhone";
      const conversationText = "Fixture conversation from iPhone";
      // Maestro answers the approval, dismisses the question, replies in the fixture thread and
      // then starts a conversation. Each message is projected before the provider gets its
      // turn, so the sends are waited for too.
      const steps = (model: Model) => ({
        "approval answered":
          fixtureThread(model)?.activities.some(
            (activity) => activity.kind === "approval.response-submitted",
          ) ?? false,
        "question dismissed": !hasQuestion(model),
        "reply in the fixture thread": userMessage(model, replyText, threadId),
        "reply sent to the provider": sends.some((send) => send.threadId === threadId),
        "new conversation started": userMessage(model, conversationText),
        "new conversation sent to the provider": sends.some((send) => send.threadId !== threadId),
      });
      let unmet: string[] = [];
      const deadline = Date.now() + simulatorWaitMs;
      while (Date.now() < deadline) {
        unmet = Object.entries(steps(await readModel()))
          .filter(([, done]) => !done)
          .map(([step]) => step);
        if (unmet.length === 0) {
          // Let the phone receive the final batches before the listener closes.
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`The simulator flows didn't finish. Still waiting for: ${unmet.join(", ")}.`);
    },
    simulatorWaitMs + 60_000,
  );
});

it("expires pairing codes, evicts the oldest, and limits sources independently", () => {
  let time = 0;
  const auth = makeMobileAuth(new Map(), () => time);
  const codes = Array.from({ length: 6 }, () => auth.createCode().code);
  expect(auth.consumeCode(codes[0]!)).toBe(false);
  expect(auth.consumeCode(codes[1]!)).toBe(true);
  expect(auth.consumeCode(codes[1]!)).toBe(false);
  for (let count = 0; count < 5; count++) auth.recordFailure("one");
  expect(auth.retryAfter("one")).toBe(60);
  expect(auth.retryAfter("two")).toBe(0);
  time += 5 * 60_000;
  expect(auth.retryAfter("one")).toBe(0);
  expect(auth.consumeCode(codes[5]!)).toBe(false);
});

it("signs APNs JWTs in IEEE P1363 form", () => {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const [header, body, signature] = signApnsToken(keys.privateKey, "team", "key", 10_000).split(
    ".",
  );
  expect(JSON.parse(Buffer.from(body!, "base64url").toString())).toEqual({ iss: "team", iat: 10 });
  expect(
    verify(
      "sha256",
      Buffer.from(header + "." + body),
      { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature!, "base64url"),
    ),
  ).toBe(true);
});
