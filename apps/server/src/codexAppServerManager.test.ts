import { createReportedCodexModelCapabilities } from "@t3tools/shared/model";
import { describe, expect, it, vi } from "vitest";
import { normalizeProviderRuntimeInfo } from "@t3tools/shared/runtimeInfo";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ApprovalRequestId,
  DEFAULT_MODEL_BY_PROVIDER,
  EventId,
  ProviderItemId,
  type ProviderEvent,
  type ProviderSession,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";

import {
  type CodexAppServerStartSessionInput,
  buildCodexInitializeParams,
  buildCodexThreadForkParams,
  buildCodexThreadOpenRequestParams,
  buildCodexTurnStartParams,
  codexReadOnlyModeEnforcement,
  codexReadOnlyModeUnderRequirements,
  codexReadOnlyPolicyDecision,
  codexReadOnlyThreadPolicyViolation,
  readCodexRequirements,
  CODEX_ELICITATION_OPENED_METHOD,
  CODEX_ELICITATION_SETTLED_METHOD,
  CODEX_ONE_OFF_WORKER_IDLE_MS,
  codexOneOffPoolKey,
  codexRequestTimeoutMs,
  CodexAppServerManager,
  CODEX_EXIT_STATUS_GRACE_MS,
  CODEX_MAX_INCOMING_MESSAGE_BYTES,
  CODEX_STDOUT_ENDED_MESSAGE,
  CodexJsonRpcError,
  classifyCodexStderrLine,
  isRecoverableThreadResumeError,
  isUnknownMethodError,
  legacyCodexApprovalDecision,
  codexSessionAllowedResponse,
  normalizeCodexModelSlug,
  readCodexAccountSnapshot,
  readEnabledSkillsFromSkillsListResponse,
  resolveCodexModelForAccount,
} from "./codexAppServerManager";
import {
  buildCodexAdditionalContext,
  buildCodexModeInstructions,
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_READ_ONLY_ESCALATION_HINT,
} from "./provider/sharedAssistantContract";
import { fingerprintSupportedSlashCommands } from "./provider/supportedSlashCommands";
import { ElicitationRegistry } from "./provider/elicitationRegistry";

const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);

async function cleanupCodexFixture(manager: CodexAppServerManager, directory: string) {
  // stopAll initiates termination; Windows keeps the cwd locked until the child exits.
  await manager.shutdown();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

type TurnStartContextParams = {
  additionalContext?: Record<string, { kind: string; value: string }>;
};

/** Every `additionalContext` value of a `turn/start` request, in key order. */
const additionalContextText = (params: unknown): string =>
  Object.entries((params as TurnStartContextParams).additionalContext ?? {})
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, entry]) => entry.value)
    .join("\n\n");
const asEventId = (value: string): EventId => EventId.makeUnsafe(value);
const currentDate = () => new Date().toISOString().slice(0, 10);

function createSendTurnHarness(input?: {
  readonly instructionContext?: Record<string, unknown>;
  readonly resumedContextSent?: boolean;
  readonly modelContextWindowTokens?: number;
}) {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      activeTurnId: undefined as TurnId | undefined,
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
    ...(input?.instructionContext ? { instructionContext: input.instructionContext } : {}),
    modelContextWindowCatalog: new Map<string, number>(),
    configuredBase: {
      model: "gpt-5.3-codex",
      ...(input?.modelContextWindowTokens !== undefined
        ? { modelContextWindowTokens: input.modelContextWindowTokens }
        : {}),
      cwd: "/tmp/project",
    } as Record<string, unknown>,
    resumedContextSent: input?.resumedContextSent ?? false,
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi
    .spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    )
    .mockResolvedValue({
      turn: {
        id: "turn_1",
      },
    });
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession };
}

function createThreadControlHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi.spyOn(
    manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
    "sendRequest",
  );
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession };
}

it.each(["gpt-5.3-codex-spark", undefined])(
  "applies Cyber Access config to the effective model for request %s",
  async (model) => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.account.type = "chatgpt";
    context.account.sparkEnabled = false;
    context.session.model = model ?? "";
    Object.assign(context, {
      reportedModelCapabilities: new Map([
        [
          DEFAULT_MODEL_BY_PROVIDER.codex,
          createReportedCodexModelCapabilities({
            model: DEFAULT_MODEL_BY_PROVIDER.codex,
            availableAccessPrograms: { cyber: ["daybreakBlue"] },
          }),
        ],
        [
          "gpt-5.3-codex",
          createReportedCodexModelCapabilities({
            model: "gpt-5.3-codex",
            availableAccessPrograms: { cyber: ["daybreakBlue"] },
          }),
        ],
      ]),
    });
    sendRequest.mockImplementation(async (_context, method) =>
      method === "config/read" ? { config: { daybreak: true } } : { turn: { id: "turn_1" } },
    );
    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Go",
      ...(model ? { model } : {}),
    });
    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({ cyberAccessProgram: "daybreakBlue" }),
    );
  },
);

function createPendingUserInputHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    pendingUserInputs: new Map([
      [
        ApprovalRequestId.makeUnsafe("req-user-input-1"),
        {
          requestId: ApprovalRequestId.makeUnsafe("req-user-input-1"),
          jsonRpcId: 42,
          threadId: asThreadId("thread_1"),
        },
      ],
    ]),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    )
    .mockResolvedValue();
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, requireSession, writeMessage, emitEvent };
}

function createPendingApprovalHarness(
  requestedPermissions: Record<string, unknown> | null = {
    filesystem: { read: true, write: true },
  },
) {
  const requestId = ApprovalRequestId.makeUnsafe("req-permissions-1");
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: asThreadId("thread_1"),
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    pendingApprovals: new Map([
      [
        requestId,
        {
          requestId,
          jsonRpcId: 43,
          method: "item/permissions/requestApproval",
          requestKind: "permission",
          responseKind: "permissions",
          ...(requestedPermissions !== null ? { requestedPermissions } : {}),
          threadId: asThreadId("thread_1"),
        },
      ],
    ]),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    )
    .mockResolvedValue();
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, requestId, requireSession, writeMessage, emitEvent };
}

describe("Codex audio delivery", () => {
  it("keeps the ordinary file when optional native audio configuration fails", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    Object.assign(context, {
      cliVersion: "0.170.0",
      reportedModelCapabilities: new Map([["gpt-5.3-codex", { inputModalities: ["audio"] }]]),
    });
    sendRequest.mockImplementation(async (_context, method) => {
      if (method === "config/read") throw new Error("configuration timeout");
      return { turn: { id: "turn" } };
    });
    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Use /tmp/audio.wav",
      audioFiles: ["/tmp/audio.wav"],
    });
    const turn = sendRequest.mock.calls.find((call) => call[1] === "turn/start")?.[2] as {
      input: Array<{ type: string }>;
    };
    expect(turn.input).toEqual([{ type: "text", text: "Use /tmp/audio.wav", text_elements: [] }]);
  });
  it.each([
    ["0.170.0", false, ["audio"]],
    ["0.170.0", true, ["text"]],
    ["0.166.0", true, ["audio"]],
    ["0.170.0", true, ["audio"]],
  ])(
    "keeps ordinary audio files usable (%s, enabled %s, %j)",
    async (version, enabled, modalities) => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      Object.assign(context, {
        cliVersion: version,
        reportedModelCapabilities: new Map([["gpt-5.3-codex", { inputModalities: modalities }]]),
      });
      sendRequest.mockImplementation(async (_context, method) =>
        method === "config/read"
          ? { config: { desktop: { f5_audio_attachments: enabled } } }
          : { turn: { id: "turn_1" } },
      );
      await manager.sendTurn({
        threadId: ThreadId.makeUnsafe("thread_1"),
        input: "Convert the attached file /tmp/audio.wav",
        audioFiles: ["/tmp/audio.wav", "/tmp/audio.wav"],
      });
      const turn = sendRequest.mock.calls.find((call) => call[1] === "turn/start")?.[2] as {
        input: Array<{ type: string }>;
      };
      expect(turn.input.filter((entry) => entry.type === "localAudio")).toHaveLength(
        version === "0.170.0" && enabled && modalities.includes("audio") ? 1 : 0,
      );
      expect(turn.input[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("/tmp/audio.wav"),
      });
    },
  );
  it("validates and dispatches a fixed model despite concurrent session changes", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    Object.assign(context, {
      cliVersion: "0.170.0",
      reportedModelCapabilities: new Map([["gpt-5.3-codex", { inputModalities: ["audio"] }]]),
    });
    sendRequest.mockImplementation(async (_context, method) => {
      if (method === "config/read") {
        context.session.model = "text-only";
        return { config: { desktop: { f5_audio_attachments: true } } };
      }
      return { turn: { id: "turn_1" } };
    });
    await manager.sendTurn({
      threadId: ThreadId.makeUnsafe("thread_1"),
      attachments: [{ type: "localAudio", path: "/tmp/audio.wav" }],
    });
    expect(sendRequest.mock.calls.find((call) => call[1] === "turn/start")?.[2]).toMatchObject({
      model: "gpt-5.3-codex",
    });
  });
  it.each([
    ["0.170.0", false, ["audio"]],
    ["0.170.0", true, ["text", "image"]],
    ["0.166.0", true, ["audio"]],
  ])(
    "rejects unsupported audio before turn dispatch (%s, enabled %s)",
    async (version, enabled, modalities) => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      Object.assign(context, {
        cliVersion: version,
        reportedModelCapabilities: new Map([["gpt-5.3-codex", { inputModalities: modalities }]]),
      });
      sendRequest.mockResolvedValue({ config: { desktop: { f5_audio_attachments: enabled } } });
      await expect(
        manager.sendTurn({
          threadId: ThreadId.makeUnsafe("thread_1"),
          attachments: [{ type: "localAudio", path: "/tmp/audio.wav" }],
        }),
      ).rejects.toThrow("audio attachments");
      expect(sendRequest.mock.calls.some((call) => call[1] === "turn/start")).toBe(false);
    },
  );

  it("sends an opted-in recording once as native localAudio", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    Object.assign(context, {
      cliVersion: "0.170.0",
      reportedModelCapabilities: new Map([["gpt-5.3-codex", { inputModalities: ["audio"] }]]),
    });
    sendRequest.mockImplementation(async (_context, method) =>
      method === "config/read"
        ? { config: { desktop: { f5_audio_attachments: true } } }
        : { turn: { id: "turn_1" } },
    );
    await manager.sendTurn({
      threadId: ThreadId.makeUnsafe("thread_1"),
      attachments: [{ type: "localAudio", path: "/tmp/audio.wav" }],
    });
    const turns = sendRequest.mock.calls.filter((call) => call[1] === "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.[2]).toMatchObject({
      input: [{ type: "localAudio", path: "/tmp/audio.wav" }],
    });
  });
});

describe("CodexAppServerManager protocol diagnostics", () => {
  it.each(["Method not found", undefined])(
    "retains JSON-RPC codes even without a message: %s",
    (message) => {
      const manager = new CodexAppServerManager();
      const reject = vi.fn();
      const resolve = vi.fn();
      const context = {
        pending: new Map([
          [
            "1",
            {
              method: "thread/turns/list",
              timeout: setTimeout(() => {}, 60_000),
              resolve,
              reject,
            },
          ],
        ]),
      };
      (
        manager as unknown as { handleResponse: (context: unknown, response: unknown) => void }
      ).handleResponse(context, {
        id: 1,
        error: { code: -32601, ...(message ? { message } : {}) },
      });
      expect(reject).toHaveBeenCalledWith(
        new CodexJsonRpcError("thread/turns/list", -32601, message ?? "Unknown JSON-RPC error"),
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(context.pending.size).toBe(0);
    },
  );

  it("appends recovery guidance to unsupported-model response errors", () => {
    const manager = new CodexAppServerManager();
    const reject = vi.fn();
    const original =
      "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";
    const context = {
      pending: new Map([
        [
          "1",
          {
            method: "turn/start",
            timeout: setTimeout(() => {}, 60_000),
            resolve: vi.fn(),
            reject,
          },
        ],
      ]),
    };

    (
      manager as unknown as {
        handleResponse: (
          context: unknown,
          response: { id: number; error: { message: string } },
        ) => void;
      }
    ).handleResponse(context, { id: 1, error: { message: original } });

    const rejectedError = reject.mock.calls[0]?.[0] as Error | undefined;
    expect(rejectedError?.message).toContain(`turn/start failed: ${original}`);
    expect(rejectedError?.message).toContain("Choose another model");
  });
  it("preserves the raw -32600 writer conflict and never treats it as missing history", () => {
    const manager = new CodexAppServerManager();
    const reject = vi.fn();
    const raw = "thread not found: thread already has an active writer";
    const context = {
      pending: new Map([
        [
          "1",
          {
            method: "thread/resume",
            timeout: setTimeout(() => {}, 60_000),
            resolve: vi.fn(),
            reject,
          },
        ],
      ]),
    };
    (
      manager as unknown as { handleResponse: (context: unknown, response: unknown) => void }
    ).handleResponse(context, { id: 1, error: { code: -32600, message: raw } });
    const error = reject.mock.calls[0]![0] as CodexJsonRpcError;
    expect(error.code).toBe(-32600);
    expect(error.rawMessage).toBe(raw);
    expect(error.message).toContain("Quit the other Codex");
    expect(isRecoverableThreadResumeError(error)).toBe(false);
    expect(context.pending.size).toBe(0);
  });

  it("does not classify model/list method errors as unsupported-model errors", () => {
    const manager = new CodexAppServerManager();
    const reject = vi.fn();
    const context = {
      pending: new Map([
        [
          "1",
          {
            method: "model/list",
            timeout: setTimeout(() => {}, 60_000),
            resolve: vi.fn(),
            reject,
          },
        ],
      ]),
    };

    (
      manager as unknown as {
        handleResponse: (
          context: unknown,
          response: { id: number; error: { message: string } },
        ) => void;
      }
    ).handleResponse(context, { id: 1, error: { message: "method not supported" } });

    expect(reject).toHaveBeenCalledWith(
      new CodexJsonRpcError("model/list", undefined, "method not supported"),
    );
  });

  it("records bounded diagnostics across malformed records without retaining their contents", () => {
    const manager = new CodexAppServerManager();
    const emitted: ProviderEvent[] = [];
    vi.spyOn(
      manager as unknown as { emitEvent: (event: ProviderEvent) => void },
      "emitEvent",
    ).mockImplementation((event) => emitted.push(event));

    const context = {
      session: {
        threadId: asThreadId("thread-protocol-diagnostics"),
      },
      pending: new Map(),
      protocolDecodeFailureCount: 0,
    };
    const handleStdoutLine = (
      manager as unknown as {
        handleStdoutLine: (session: typeof context, line: string) => void;
      }
    ).handleStdoutLine.bind(manager);

    const firstMalformed = `{${"sensitive-output".repeat(8_192)}`;
    const secondMalformed = "not-json-sensitive-output";
    handleStdoutLine(context, firstMalformed);
    handleStdoutLine(context, JSON.stringify({ id: "untracked", result: "x".repeat(128_000) }));
    handleStdoutLine(context, secondMalformed);

    expect(emitted).toHaveLength(2);
    expect(emitted.map((event) => event.method)).toEqual([
      "protocol/parseError",
      "protocol/parseError",
    ]);
    expect(emitted.map((event) => event.payload)).toEqual([
      {
        recordByteLength: Buffer.byteLength(firstMalformed, "utf8"),
        recordSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        occurrence: 1,
      },
      {
        recordByteLength: Buffer.byteLength(secondMalformed, "utf8"),
        recordSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        occurrence: 2,
      },
    ]);
    expect(JSON.stringify(emitted)).not.toContain("sensitive-output");
  });
});

function createSkillsRefreshHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: asThreadId("thread_1"),
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      cwd: "/tmp/project",
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
    child: {} as never,
    output: {} as never,
    pending: new Map(),
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    instructionContext: {
      cwd: "/tmp/project",
    },
    modelContextWindowCatalog: new Map<string, number>(),
    configuredBase: {
      model: "gpt-5.3-codex",
    },
    availableSkills: [],
    supportedCommandsFingerprint: fingerprintSupportedSlashCommands([]),
    skillsLoaded: false,
    skillRefreshInFlight: false,
    skillRefreshPending: false,
    initialSkillsRetryTimeout: undefined,
    initialSkillsRetryAttempted: false,
    resumedContextSent: false,
    nextRequestId: 1,
    stopping: false,
  };

  (
    manager as unknown as {
      sessions: Map<ThreadId, unknown>;
    }
  ).sessions.set(context.session.threadId, context);

  const sendRequest = vi.spyOn(
    manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
    "sendRequest",
  );
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, sendRequest, emitEvent };
}

describe("classifyCodexStderrLine", () => {
  it("ignores empty lines", () => {
    expect(classifyCodexStderrLine("   ")).toBeNull();
  });

  it("ignores non-error structured codex logs", () => {
    const line =
      "2026-02-08T04:24:19.241256Z  WARN codex_core::features: unknown feature key in config: skills";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores known benign rollout path errors", () => {
    const line =
      "\u001b[2m2026-02-08T04:24:20.085687Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_core::rollout::list\u001b[0m: state db missing rollout path for thread 019c3b6c-46b8-7b70-ad23-82f824d161fb";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores opentelemetry exporter noise", () => {
    const line =
      '2026-04-10T15:53:06.704277Z ERROR opentelemetry_sdk:  name="BatchSpanProcessor.Flush.ExportError" reason="InternalFailure(\\"reqwest::Error { kind: Status(400, None), url: \\\\\\"https://otel-mobile.doordash.com/v1/logs\\\\\\" }\\")" Failed during the export process';
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores cross-version model-cache TTL errors", () => {
    const line =
      "\u001b[2m2026-08-20T14:48:43.142211Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_models_manager::manager\u001b[0m: failed to renew cache TTL: missing field `supports_parallel_tool_calls` at line 4921 column 5";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("keeps other model-cache TTL errors visible", () => {
    const line =
      "2026-08-20T14:48:43.142211Z ERROR codex_models_manager::manager: failed to renew cache TTL: permission denied";
    expect(classifyCodexStderrLine(line)).toEqual({ message: line });
  });

  it("keeps unknown structured errors", () => {
    const line = "2026-02-08T04:24:20.085687Z ERROR codex_core::runtime: unrecoverable failure";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
  });

  it("keeps plain stderr messages", () => {
    const line = "fatal: permission denied";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
  });
});

describe("normalizeCodexModelSlug", () => {
  it("maps 5.6 aliases to gpt-5.6-sol", () => {
    expect(normalizeCodexModelSlug("5.6")).toBe("gpt-5.6-sol");
    expect(normalizeCodexModelSlug("gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizeCodexModelSlug("gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("maps 5.5 aliases to gpt-5.5", () => {
    expect(normalizeCodexModelSlug("5.5")).toBe("gpt-5.5");
  });

  it("maps 5.3 aliases to gpt-5.3-codex", () => {
    expect(normalizeCodexModelSlug("5.3")).toBe("gpt-5.3-codex");
    expect(normalizeCodexModelSlug("gpt-5.3")).toBe("gpt-5.3-codex");
  });

  it("prefers codex id when model differs", () => {
    expect(normalizeCodexModelSlug("gpt-5.3", "gpt-5.3-codex")).toBe("gpt-5.3-codex");
  });

  it("keeps non-aliased models as-is", () => {
    expect(normalizeCodexModelSlug("gpt-5.2-codex")).toBe("gpt-5.2-codex");
    expect(normalizeCodexModelSlug("gpt-5.2")).toBe("gpt-5.2");
  });
});

describe("isRecoverableThreadResumeError", () => {
  it("recovers a missing rollout but never retries authorization or rate limit failures", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: no rollout found for thread id abc"),
      ),
    ).toBe(true);
    for (const reason of [
      "rate limit exceeded",
      "unauthorized",
      "permission denied",
      "thread not found: already has an active writer",
    ]) {
      expect(isRecoverableThreadResumeError(new Error(`thread/resume failed: ${reason}`))).toBe(
        false,
      );
    }
  });
  it("matches not-found resume errors", () => {
    expect(
      isRecoverableThreadResumeError(new Error("thread/resume failed: thread not found")),
    ).toBe(true);
  });

  it("ignores non-resume errors", () => {
    expect(
      isRecoverableThreadResumeError(new Error("thread/start failed: permission denied")),
    ).toBe(false);
  });

  it("ignores non-recoverable resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: timed out waiting for server"),
      ),
    ).toBe(false);
  });
});

describe("codexReadOnlyThreadPolicyViolation", () => {
  it.each([
    [{ sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" }, undefined],
    [{ sandboxPolicy: { type: "readOnly", networkAccess: false } }, undefined],
    [{ thread: { id: "t" } }, undefined],
    [
      { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" },
      "reported sandbox dangerFullAccess",
    ],
    [{ sandboxPolicy: { type: "dangerFullAccess" } }, "reported sandbox dangerFullAccess"],
    [
      { sandbox: { type: "readOnly", networkAccess: true } },
      "reported sandbox readOnly with network access",
    ],
    [
      { sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "on-request" },
      "reported approval policy on-request",
    ],
  ])("checks %j", (response, expected) => {
    expect(codexReadOnlyThreadPolicyViolation(response)).toBe(expected);
  });

  it.each([
    [{ sandbox: { type: "dangerFullAccess" }, approvalPolicy: "untrusted" }, undefined],
    [{ sandbox: { type: "dangerFullAccess" } }, undefined],
    [
      { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" },
      "reported approval policy never",
    ],
  ])("requires Codex to ask under policy enforcement: %j", (response, expected) => {
    expect(codexReadOnlyThreadPolicyViolation(response, "ask-every-command")).toBe(expected);
  });

  it.each([
    [
      { sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "on-request" },
      undefined,
    ],
    [
      { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "on-request" },
      "reported sandbox dangerFullAccess",
    ],
    [
      { sandbox: { type: "readOnly", networkAccess: true }, approvalPolicy: "on-request" },
      "reported sandbox readOnly with network access",
    ],
    [
      { sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" },
      "reported approval policy never",
    ],
  ])("requires the sandbox and on-request when asking on escalation: %j", (response, expected) => {
    expect(codexReadOnlyThreadPolicyViolation(response, "ask-on-escalation")).toBe(expected);
  });
});

describe("Codex requirements for read-only stages", () => {
  it("reads the allowed approval policies and sandbox modes, ignoring granular entries", () => {
    expect(
      readCodexRequirements({
        requirements: {
          allowedApprovalPolicies: ["on-request", { granular: {} }, "never"],
          allowedSandboxModes: ["read-only"],
        },
      }),
    ).toEqual({
      allowedApprovalPolicies: new Set(["on-request", "never"]),
      allowedSandboxModes: new Set(["read-only"]),
    });
    expect(readCodexRequirements({ requirements: null })).toBeUndefined();
    expect(
      readCodexRequirements({
        requirements: { allowedApprovalPolicies: null, allowedSandboxModes: null },
      }),
    ).toEqual({});
    expect(readCodexRequirements(undefined)).toBeUndefined();
  });

  const allFullAccess = ["workspace-write", "read-only", "danger-full-access"];
  it.each([
    [null, allFullAccess, "ask-every-command"],
    [["untrusted", "on-request", "never"], allFullAccess, "ask-every-command"],
    [["on-request", "never"], allFullAccess, "ask-on-escalation"],
    [["on-request"], allFullAccess, "ask-on-escalation"],
    [["never"], allFullAccess, "sandbox"],
    [[], allFullAccess, "ask-every-command"],
    // Without danger-full-access, asking before every command would run unsandboxed anyway.
    [null, ["workspace-write", "read-only"], "ask-on-escalation"],
    [["untrusted", "on-request", "never"], ["read-only"], "ask-on-escalation"],
    [["untrusted", "never"], ["read-only"], "sandbox"],
    [["untrusted"], ["read-only"], "ask-every-command"],
  ] as const)(
    "picks a policy stage's mode for approval policies %j and sandbox modes %j: %s",
    (approvals, sandboxes, expected) => {
      expect(
        codexReadOnlyModeUnderRequirements("policy", {
          ...(approvals ? { allowedApprovalPolicies: new Set<string>(approvals) } : {}),
          allowedSandboxModes: new Set<string>(sandboxes),
        }),
      ).toBe(expected);
    },
  );

  it("keeps a sandboxed stage sandboxed and asks when nothing is known", () => {
    expect(
      codexReadOnlyModeUnderRequirements("sandbox", {
        allowedApprovalPolicies: new Set(["on-request"]),
      }),
    ).toBe("sandbox");
    expect(codexReadOnlyModeUnderRequirements("policy", undefined)).toBe("ask-every-command");
    expect(codexReadOnlyModeEnforcement("ask-on-escalation")).toBe("policy");
    expect(codexReadOnlyModeEnforcement("ask-every-command")).toBe("policy");
    expect(codexReadOnlyModeEnforcement("sandbox")).toBe("sandbox");
  });
});

describe("codexReadOnlyPolicyDecision", () => {
  const command = (value: unknown, extra: Record<string, unknown> = {}) =>
    codexReadOnlyPolicyDecision("item/commandExecution/requestApproval", {
      command: value,
      ...extra,
    });

  it("accepts read-only commands, unwrapping the shell Codex reports them in", () => {
    expect(command("git status")).toEqual({ decision: "accept" });
    expect(command("/bin/zsh -lc 'git log --oneline -5 | head -3'")).toEqual({
      decision: "accept",
    });
    expect(
      codexReadOnlyPolicyDecision("execCommandApproval", {
        command: ["/bin/bash", "-lc", "rg -n foo src"],
      }),
    ).toEqual({ decision: "accept" });
    expect(
      codexReadOnlyPolicyDecision("execCommandApproval", { command: ["git", "diff", "HEAD~1"] }),
    ).toEqual({ decision: "accept" });
  });

  it("refuses terminal input, managed checkpoints and network amendments", () => {
    expect(command("git status", { kind: "writeStdin" })).toEqual({
      decision: "decline",
      reason: "writeStdin requests are not allowed",
    });
    expect(command("git status", { kind: "humanCommand" })).toMatchObject({ decision: "decline" });
    expect(command("git status", { kind: "command" })).toEqual({ decision: "accept" });
    expect(
      command("git status", {
        proposedNetworkPolicyAmendments: [{ host: "example.com", action: "allow" }],
      }),
    ).toEqual({ decision: "decline", reason: "more permissions are not allowed" });
    // Codex sends empty lists on ordinary requests.
    expect(command("git status", { proposedNetworkPolicyAmendments: [] })).toEqual({
      decision: "accept",
    });
    // The amendment Codex proposes for a rerun outside the sandbox is ignored.
    expect(command("/bin/zsh -lc ls", { proposedExecpolicyAmendment: ["ls"] })).toEqual({
      decision: "accept",
    });
  });

  it("refuses writes, unknown programs and escalations", () => {
    expect(command("/bin/zsh -lc 'touch marker'")).toMatchObject({ decision: "decline" });
    expect(command("/bin/zsh -lc 'git status; rm -rf x'")).toMatchObject({
      decision: "decline",
    });
    expect(command("zsh -c 'git status' extra")).toMatchObject({ decision: "decline" });
    expect(command("git status", { additionalPermissions: { network: true } })).toEqual({
      decision: "decline",
      reason: "more permissions are not allowed",
    });
    expect(command(undefined)).toEqual({ decision: "decline", reason: "no command to check" });
    expect(
      codexReadOnlyPolicyDecision("execCommandApproval", { command: ["sh", "-c", "a", "b"] }),
    ).toEqual({ decision: "decline", reason: "`sh` is not on the read-only allowlist" });
    expect(
      codexReadOnlyPolicyDecision("execCommandApproval", { command: ["cat", "a b", "$HOME"] }),
    ).toEqual({ decision: "decline", reason: "no command to check" });
  });

  it("accepts file reads, refuses edits and permissions, and leaves elicitations alone", () => {
    expect(codexReadOnlyPolicyDecision("item/fileRead/requestApproval", {})).toEqual({
      decision: "accept",
    });
    for (const method of [
      "item/fileChange/requestApproval",
      "applyPatchApproval",
      "item/permissions/requestApproval",
    ])
      expect(codexReadOnlyPolicyDecision(method, {})).toMatchObject({ decision: "decline" });
    expect(codexReadOnlyPolicyDecision("mcpServer/elicitation/request", {})).toBeUndefined();
  });
});

describe("Codex runtime-mode thread configuration", () => {
  it.each([
    ["approval-required", "untrusted", "read-only", "user"],
    ["auto-accept-edits", "on-request", "workspace-write", "user"],
    ["auto", "on-request", "workspace-write", "auto_review"],
    ["full-access", "never", "danger-full-access", "user"],
  ] as const)(
    "sends explicit reviewer state for %s on start and resume",
    (runtimeMode, approvalPolicy, sandbox, approvalsReviewer) => {
      const params = buildCodexThreadOpenRequestParams({
        runtimeMode,
        resumeThreadId: "provider-thread-1",
      });
      const expected = { approvalPolicy, sandbox, approvalsReviewer };
      expect(params.start).toMatchObject(expected);
      expect(params.resume).toMatchObject(expected);
      expect(params.resume).toMatchObject({ excludeTurns: true });
    },
  );

  it("configures MCP startup grace and concurrent reasoning on start, resume and fork", () => {
    const input = { runtimeMode: "full-access", resumeThreadId: "provider-thread-1" } as const;
    const params = buildCodexThreadOpenRequestParams(input);
    const config = {
      mcp_optional_startup_grace_ms: 10_000,
      "features.concurrent_reasoning_summaries": true,
    };
    expect(params.start.config).toEqual(config);
    expect(params.resume?.config).toEqual(config);
    expect(buildCodexThreadForkParams(input, "provider-thread-1").config).toEqual(config);
  });

  it.each(["unattended-readonly", "attended-readonly"] as const)(
    "forces read-only, never-approve configuration for %s",
    (workflowExecutionProfile) => {
      const params = buildCodexThreadOpenRequestParams({
        runtimeMode: "full-access",
        workflowExecutionProfile,
        resumeThreadId: "provider-thread-1",
      });
      const expected = {
        approvalPolicy: "never",
        sandbox: "read-only",
        approvalsReviewer: "user",
      };
      expect(params.start).toMatchObject(expected);
      expect(params.resume).toMatchObject(expected);
      expect(params.resume).toMatchObject({ excludeTurns: true });
    },
  );

  it.each([
    ["ask-every-command", { approvalPolicy: "untrusted", sandbox: "danger-full-access" }],
    ["ask-on-escalation", { approvalPolicy: "on-request", sandbox: "read-only" }],
    ["sandbox", { approvalPolicy: "never", sandbox: "read-only" }],
  ] as const)("opens a %s stage with its own policy", (readOnlyMode, policy) => {
    const input = {
      runtimeMode: "full-access",
      workflowExecutionProfile: "unattended-readonly",
      readOnlyMode,
      resumeThreadId: "provider-thread-1",
    } as const;
    const params = buildCodexThreadOpenRequestParams(input);
    const expected = { ...policy, approvalsReviewer: "user" };
    expect(params.start).toMatchObject(expected);
    expect(params.resume).toMatchObject(expected);
    expect(buildCodexThreadForkParams(input, "provider-thread-1")).toMatchObject(expected);
  });
});

describe("readCodexAccountSnapshot", () => {
  it("disables spark for chatgpt plus accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "chatgpt",
        email: "plus@example.com",
        planType: "plus",
      }),
    ).toEqual({
      type: "chatgpt",
      planType: "plus",
      sparkEnabled: false,
    });
  });

  it("keeps spark enabled for chatgpt pro accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "chatgpt",
        email: "pro@example.com",
        planType: "pro",
      }),
    ).toEqual({
      type: "chatgpt",
      planType: "pro",
      sparkEnabled: true,
    });
  });

  it("keeps spark enabled for api key accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "apiKey",
      }),
    ).toEqual({
      type: "apiKey",
      planType: null,
      sparkEnabled: true,
    });
  });
});

describe("resolveCodexModelForAccount", () => {
  it("falls back from spark to default for unsupported chatgpt plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "plus",
        sparkEnabled: false,
      }),
    ).toBe("gpt-5.3-codex");
  });

  it("keeps spark for supported plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "pro",
        sparkEnabled: true,
      }),
    ).toBe("gpt-5.3-codex-spark");
  });
});

describe("readEnabledSkillsFromSkillsListResponse", () => {
  it("keeps only enabled skills and prefers interface short descriptions", () => {
    expect(
      readEnabledSkillsFromSkillsListResponse({
        data: [
          {
            cwd: "/tmp/project",
            skills: [
              {
                name: "review",
                description: "Review the current diff in detail",
                shortDescription: "Legacy review",
                interface: {
                  shortDescription: "Review the diff",
                },
                enabled: true,
              },
              {
                name: "disabled",
                description: "Should not surface",
                enabled: false,
              },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        name: "review",
        description: "Review the diff",
      },
    ]);
  });

  it("reports malformed enabled skills to the caller", () => {
    const dropped: string[] = [];

    expect(
      readEnabledSkillsFromSkillsListResponse(
        {
          data: [
            {
              cwd: "/tmp/project",
              skills: [
                {
                  description: "Missing a name",
                  path: "/tmp/project/.codex/skills/unnamed/SKILL.md",
                  enabled: true,
                },
                {
                  name: "missing-description",
                  path: "/tmp/project/.codex/skills/missing-description/SKILL.md",
                  enabled: true,
                },
              ],
            },
          ],
        },
        {
          onDroppedSkill: ({ reason, skill }) => {
            dropped.push(`${reason}:${String(skill.path ?? "unknown")}`);
          },
        },
      ),
    ).toEqual([]);

    expect(dropped).toEqual([
      "missing_name:/tmp/project/.codex/skills/unnamed/SKILL.md",
      "missing_description:/tmp/project/.codex/skills/missing-description/SKILL.md",
    ]);
  });
});

describe("startSession", () => {
  it("retires a broken writer and fails requests already waiting for a response", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "codex-writer-failure-"));
    const binaryPath = path.join(directory, "codex.cjs");
    writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
    const manager = new CodexAppServerManager();
    vi.spyOn(
      manager as unknown as { assertSupportedCodexCliVersion: () => string },
      "assertSupportedCodexCliVersion",
    ).mockReturnValue("0.166.0");
    const internal = manager as unknown as {
      sessions: Map<
        string,
        {
          child: { stdin: import("node:stream").Writable };
          phase?: string;
          pending: Map<string, { wasWritten: boolean }>;
        }
      >;
      sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
    };
    const bootstrap = () =>
      vi
        .spyOn(internal, "sendRequest")
        .mockImplementation(async (_context, method) =>
          method === "thread/start" ? { thread: { id: "native-thread" } } : {},
        );
    const initial = bootstrap();
    const input = {
      threadId: asThreadId("writer-failure"),
      cwd: directory,
      runtimeMode: "full-access" as const,
      providerOptions: { codex: { binaryPath } },
    };
    try {
      await manager.startSession(input);
      initial.mockRestore();
      const context = internal.sessions.get(input.threadId)!;
      const pending = internal.sendRequest(context, "thread/read", {});
      const rejected = expect(pending).rejects.toThrow("EPIPE");
      await vi.waitFor(() =>
        expect([...context.pending.values()].some((entry) => entry.wasWritten)).toBe(true),
      );
      context.child.stdin.emit("error", new Error("EPIPE"));
      await rejected;
      expect(context.pending.size).toBe(0);
      expect(context.phase).toBe("draining");
      await expect(internal.sendRequest(context, "thread/read", {})).rejects.toThrow();
      const replacementBootstrap = bootstrap();
      try {
        await manager.startSession(input);
        expect(internal.sessions.get(input.threadId)).not.toBe(context);
      } finally {
        replacementBootstrap.mockRestore();
      }
    } finally {
      initial.mockRestore();
      await cleanupCodexFixture(manager, directory);
    }
  });

  it.each([
    [{ thread: { id: "native-thread" }, sandbox: { type: "dangerFullAccess" } }, false],
    [
      {
        thread: { id: "native-thread" },
        sandbox: { type: "readOnly", networkAccess: false },
        approvalPolicy: "never",
      },
      true,
    ],
  ] as const)(
    "fails a read-only workflow start closed unless Codex reports the read-only sandbox (%j)",
    async (response, starts) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-readonly-start-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", {
        mode: 0o755,
      });
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.166.0");
      const sent: Array<[string, unknown]> = [];
      const send = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockImplementation(async (_context, method, params) => {
          sent.push([method, params]);
          return method === "thread/start" ? response : {};
        });
      try {
        const started = manager.startSession({
          threadId: asThreadId("readonly-start"),
          cwd: directory,
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          providerOptions: { codex: { binaryPath } },
        });
        if (starts) await expect(started).resolves.toBeDefined();
        else
          await expect(started).rejects.toThrow(
            "Codex did not apply the read-only sandbox (reported sandbox dangerFullAccess).",
          );
        expect(sent.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
          sandbox: "read-only",
          approvalPolicy: "never",
        });
      } finally {
        send.mockRestore();
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  it.each([true, false])(
    "runs a read-only stage in the rules-free home and leaves other sessions in the instance home (read-only: %s)",
    async (readOnly) => {
      const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-readonly-home-")));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(
        binaryPath,
        "#!/usr/bin/env node\nconst fs = require('fs');\nfs.writeFileSync(process.argv[1] + '.argv', JSON.stringify(process.argv.slice(2)));\nfs.writeFileSync(process.argv[1] + '.home', process.env.CODEX_HOME ?? '');\nprocess.stdin.resume();\n",
        { mode: 0o755 },
      );
      const instanceHome = path.join(directory, "instance-home");
      mkdirSync(path.join(instanceHome, "rules"), { recursive: true });
      writeFileSync(path.join(instanceHome, "rules", "default.rules"), "allow");
      writeFileSync(path.join(instanceHome, "auth.json"), "{}");
      const readOnlyHome = path.join(directory, "codex-readonly", "codex");
      const manager = new CodexAppServerManager();
      const version = vi
        .spyOn(
          manager as unknown as { assertSupportedCodexCliVersion: () => string },
          "assertSupportedCodexCliVersion",
        )
        .mockReturnValue("0.166.0");
      const send = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockImplementation(async (_context, method) =>
          method === "thread/start"
            ? {
                thread: { id: "native-thread" },
                sandbox: { type: "readOnly", networkAccess: false },
                approvalPolicy: "never",
              }
            : method === "config/read"
              ? { config: {}, origins: {}, layers: [] }
              : {},
        );
      try {
        await manager.startSession({
          threadId: asThreadId("readonly-home"),
          cwd: directory,
          runtimeMode: "full-access",
          ...(readOnly ? { workflowExecutionProfile: "unattended-readonly" as const } : {}),
          readOnlyHomePath: readOnlyHome,
          providerOptions: { codex: { binaryPath, homePath: instanceHome } },
        });
        const expectedHome = readOnly ? readOnlyHome : instanceHome;
        expect((version.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
          homePath: expectedHome,
        });
        await vi.waitFor(() =>
          expect(readFileSync(`${binaryPath}.home`, "utf8")).toBe(expectedHome),
        );
        // File credentials and pinned project markers only for the read-only stage.
        const argv = (JSON.parse(readFileSync(`${binaryPath}.argv`, "utf8")) as string[]).join(" ");
        expect(argv.includes('-c project_root_markers=[".git"]')).toBe(readOnly);
        expect(argv.includes('-c cli_auth_credentials_store="file"')).toBe(readOnly);
        // Only the read-only stage asks Codex which project layers it loads.
        expect(
          send.mock.calls.filter(([, method]) => method === "config/read").map(([, , p]) => p),
        ).toEqual(readOnly ? [{ cwd: directory, includeLayers: true }] : []);
        if (readOnly) {
          expect(readdirSync(readOnlyHome)).toContain("auth.json");
          expect(readdirSync(readOnlyHome)).not.toContain("rules");
        } else {
          expect(existsSync(readOnlyHome)).toBe(false);
        }
      } finally {
        send.mockRestore();
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  it.each(["rules", "unlisted", "failed"] as const)(
    "refuses a read-only stage when Codex's own project layers can't be cleared (%s)",
    async (scenario) => {
      const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-readonly-layers-")));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
      const instanceHome = path.join(directory, "instance-home");
      mkdirSync(instanceHome, { recursive: true });
      writeFileSync(path.join(instanceHome, "auth.json"), "{}");
      // A layer managed `project_root_markers` would reach: above any `.git`, so F5's own walk
      // doesn't see it.
      const managedLayer = path.join(directory, "outer", ".codex");
      mkdirSync(path.join(managedLayer, "rules"), { recursive: true });
      writeFileSync(path.join(managedLayer, "rules", "default.rules"), "allow");
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.170.0");
      const send = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockImplementation(async (_context, method) => {
          if (method === "config/read") {
            if (scenario === "failed") throw new Error("unknown method");
            return {
              config: {},
              origins: {},
              layers:
                scenario === "rules"
                  ? [
                      { name: { type: "user", file: path.join(instanceHome, "config.toml") } },
                      { name: { type: "project", dotCodexFolder: managedLayer } },
                    ]
                  : null,
            };
          }
          return method === "thread/start"
            ? {
                thread: { id: "native-thread" },
                sandbox: { type: "readOnly", networkAccess: false },
                approvalPolicy: "never",
              }
            : {};
        });
      try {
        await expect(
          manager.startSession({
            threadId: asThreadId(`readonly-layers-${scenario}`),
            cwd: directory,
            runtimeMode: "full-access",
            workflowExecutionProfile: "unattended-readonly",
            readOnlyHomePath: path.join(directory, "codex-readonly", "codex"),
            providerOptions: { codex: { binaryPath, homePath: instanceHome } },
          }),
        ).rejects.toThrow(
          scenario === "rules"
            ? path.join(managedLayer, "rules", "default.rules")
            : "project config it loads",
        );
        expect(send.mock.calls.some(([, method]) => method === "thread/start")).toBe(false);
      } finally {
        send.mockRestore();
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  it.each([
    // An organisation that forbids `untrusted` (MDM requirements.toml), exactly as Codex 0.170
    // reported it in gate G1 (docs/reviews/read-only-live-gates.md).
    [
      {
        allowedApprovalPolicies: ["on-request", "never"],
        allowedSandboxModes: ["workspace-write", "read-only", "danger-full-access"],
      },
      "ask-on-escalation",
    ],
    // `untrusted` allowed, but not the unsandboxed mode it needs.
    [
      {
        allowedApprovalPolicies: ["untrusted", "on-request", "never"],
        allowedSandboxModes: ["workspace-write", "read-only"],
      },
      "ask-on-escalation",
    ],
    [{ allowedApprovalPolicies: ["never"] }, "sandbox"],
    [{ allowedApprovalPolicies: ["untrusted", "on-request", "never"] }, "ask-every-command"],
    [null, "ask-every-command"],
    // A Codex without `configRequirements/read` keeps the requested mode.
    ["read fails", "ask-every-command"],
  ] as const)(
    "runs a policy-enforced stage under Codex requirements %j as %s",
    async (requirements, expected) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-readonly-requirements-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", {
        mode: 0o755,
      });
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.170.0");
      const events: Array<Record<string, unknown>> = [];
      manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
      const sent: Array<[string, unknown]> = [];
      const sandboxed = expected === "sandbox";
      const policy = {
        "ask-every-command": { sandbox: "danger-full-access", approvalPolicy: "untrusted" },
        "ask-on-escalation": { sandbox: "read-only", approvalPolicy: "on-request" },
        sandbox: { sandbox: "read-only", approvalPolicy: "never" },
      }[expected];
      const send = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockImplementation(async (_context, method, params) => {
          sent.push([method, params]);
          if (method === "configRequirements/read") {
            if (requirements === "read fails")
              throw new Error("configRequirements/read failed: Method not found");
            return { requirements };
          }
          if (method === "thread/start")
            return {
              thread: { id: "native-thread" },
              sandbox: { type: policy.sandbox === "read-only" ? "readOnly" : "dangerFullAccess" },
              approvalPolicy: policy.approvalPolicy,
            };
          if (method === "turn/start") return { turn: { id: "turn-1" } };
          return {};
        });
      try {
        const threadId = asThreadId("readonly-requirements");
        const session = await manager.startSession({
          threadId,
          cwd: directory,
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          readOnlyEnforcement: "policy",
          providerOptions: { codex: { binaryPath } },
        });
        expect(sent.find(([method]) => method === "thread/start")?.[1]).toMatchObject(policy);
        // Only the forge-only fallback differs from the policy enforcement F5 requested, and the
        // session reports what the stage really runs under for ProviderService to record.
        expect(events.some((event) => event.method === "configWarning")).toBe(sandboxed);
        expect(session.readOnlyEnforcement).toBe(sandboxed ? "sandbox" : "policy");

        // Every turn restates the mode's policy, and only "ask on escalation" tells the model
        // to escalate: the fallback refuses escalations, and asking every command needs none.
        await manager.sendTurn({ threadId, input: "Review the change" });
        const turn = sent.find(
          ([method]) => method === "turn/start",
        )?.[1] as TurnStartContextParams & Record<string, unknown>;
        expect(turn).toMatchObject({
          approvalPolicy: policy.approvalPolicy,
          sandboxPolicy:
            policy.sandbox === "read-only"
              ? { type: "readOnly", networkAccess: false }
              : { type: "dangerFullAccess" },
        });
        expect(turn.additionalContext?.f5_workflow_escalation?.value).toBe(
          expected === "ask-on-escalation" ? CODEX_READ_ONLY_ESCALATION_HINT : undefined,
        );
      } finally {
        send.mockRestore();
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  describe("Git helpers in a policy-enforced read-only stage", () => {
    /**
     * Starts a read-only stage in `stage` with a Codex stand-in that records the environment it
     * was launched with, and returns what to ask it and where its answers go.
     */
    async function startStage(input: {
      readonly directory: string;
      readonly stage: string;
      readonly requirements: unknown;
    }) {
      const envLog = path.join(input.directory, "env.json");
      const binaryPath = path.join(input.directory, "codex.cjs");
      writeFileSync(
        binaryPath,
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(envLog)}, JSON.stringify(process.env));\nprocess.stdin.resume();\n`,
        { mode: 0o755 },
      );
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.170.0");
      const sandboxed =
        codexReadOnlyModeUnderRequirements(
          "policy",
          readCodexRequirements({ requirements: input.requirements }),
        ) === "sandbox";
      vi.spyOn(
        manager as unknown as {
          sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
        },
        "sendRequest",
      ).mockImplementation(async (_context, method) => {
        if (method === "configRequirements/read") return { requirements: input.requirements };
        if (method === "thread/start")
          return {
            thread: { id: "native-thread" },
            sandbox: { type: sandboxed ? "readOnly" : "dangerFullAccess" },
            approvalPolicy: sandboxed ? "never" : "untrusted",
          };
        return {};
      });
      const threadId = asThreadId("readonly-git-helpers");
      const session = await manager.startSession({
        threadId,
        cwd: input.stage,
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
        readOnlyEnforcement: "policy",
        providerOptions: { codex: { binaryPath } },
      });
      await vi.waitFor(() => expect(existsSync(envLog)).toBe(true));
      const environment = JSON.parse(readFileSync(envLog, "utf8")) as Record<string, string>;
      const internals = manager as unknown as {
        sessions: Map<string, unknown>;
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
        writeMessage: (...args: unknown[]) => Promise<void>;
      };
      const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
      const events: Array<Record<string, unknown>> = [];
      manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
      const context = internals.sessions.get(threadId)!;
      const ask = (id: number, command: string, cwd?: string) =>
        internals.handleServerRequest(context, {
          id,
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "native-thread",
            turnId: "turn_1",
            itemId: `item-${id}`,
            command: `/bin/zsh -lc ${JSON.stringify(command)}`,
            ...(cwd ? { cwd } : {}),
          },
        });
      const answers = () =>
        writeMessage.mock.calls.map(([, response]) => response as Record<string, unknown>);
      const refusals = () =>
        events
          .filter((event) => event.method === "f5/readOnly/refused")
          .map((event) => [event.itemId, (event.payload as { reason?: string }).reason]);
      const pairs = Array.from({ length: Number(environment.GIT_CONFIG_COUNT ?? 0) }, (_, at) => [
        environment[`GIT_CONFIG_KEY_${at}`],
        environment[`GIT_CONFIG_VALUE_${at}`],
      ]);
      return { manager, session, environment, pairs, ask, answers, refusals, writeMessage };
    }

    const repositories = (prefix: string) => {
      const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
      const stage = path.join(directory, "stage");
      const other = path.join(directory, "other");
      for (const repo of [stage, other]) execFileSync("git", ["init", "-q", repo]);
      return { directory, stage, other };
    };

    it("launches with the overrides and refuses Git in a repository they don't cover", async () => {
      const { directory, stage, other } = repositories("codex-readonly-git-");
      execFileSync("git", ["-C", stage, "config", "diff.external", "./stage-helper.sh"]);
      execFileSync("git", ["-C", other, "config", "diff.driver.textconv", "./other-helper.sh"]);
      const started = await startStage({ directory, stage, requirements: null });
      try {
        expect(started.environment).toMatchObject({
          GIT_OPTIONAL_LOCKS: "0",
          GIT_PAGER: "cat",
          GIT_NO_LAZY_FETCH: "1",
        });
        // The stage's own helper is turned off for the whole session.
        expect(started.pairs).toEqual(
          expect.arrayContaining([
            ["core.fsmonitor", "false"],
            ["diff.external", ""],
          ]),
        );

        // Written as the shell reads it: a backslash would escape the next character.
        const otherInCommand = other.replaceAll("\\", "/");
        started.ask(1, "git diff --stat");
        started.ask(2, `git -C ${otherInCommand} diff`);
        started.ask(3, "git status --short", other);
        started.ask(4, `cd ${otherInCommand} && git log -p -1`);
        started.ask(5, `cat ${otherInCommand}/README.md`);
        await vi.waitFor(() => expect(started.writeMessage).toHaveBeenCalledTimes(5));
        // A helper added to the stage's repository after the launch has no override.
        execFileSync("git", ["-C", stage, "config", "filter.late.clean", "./late.sh"]);
        started.ask(6, "git status --short");

        await vi.waitFor(() => expect(started.writeMessage).toHaveBeenCalledTimes(6));
        expect(started.answers().toSorted((a, b) => Number(a.id) - Number(b.id))).toEqual([
          { id: 1, result: { decision: "accept" } },
          { id: 2, result: { decision: "decline" } },
          { id: 3, result: { decision: "decline" } },
          { id: 4, result: { decision: "decline" } },
          { id: 5, result: { decision: "accept" } },
          { id: 6, result: { decision: "decline" } },
        ]);
        const reasons = new Map(started.refusals() as Array<[string, string]>);
        for (const item of ["item-2", "item-3", "item-4"])
          expect(reasons.get(item), item).toContain(
            `the Git config of ${other} sets \`diff.driver.textconv\``,
          );
        expect(reasons.get("item-6")).toContain(
          `the Git config of ${stage} sets \`filter.late.clean\``,
        );
      } finally {
        await cleanupCodexFixture(started.manager, directory);
      }
    });

    it.each([
      // The sandbox fallback approves nothing, so an unreadable config costs it nothing.
      [{ allowedApprovalPolicies: ["never"] }, "sandbox"],
      [null, "policy"],
    ] as const)(
      "starts with an unreadable Git config under requirements %j (%s)",
      async (requirements, enforcement) => {
        const { directory, stage } = repositories("codex-readonly-git-unreadable-");
        writeFileSync(path.join(stage, ".git", "config"), "[core\n");
        const started = await startStage({ directory, stage, requirements });
        try {
          expect(started.session.readOnlyEnforcement).toBe(enforcement);
          expect(started.pairs).toContainEqual(["core.fsmonitor", "false"]);
          if (enforcement === "sandbox") return;
          // Where F5 does approve commands, Git is refused until its config can be read.
          started.ask(1, "git status --short");
          started.ask(2, "ls");
          await vi.waitFor(() => expect(started.writeMessage).toHaveBeenCalledTimes(2));
          expect(started.answers().toSorted((a, b) => Number(a.id) - Number(b.id))).toEqual([
            { id: 1, result: { decision: "decline" } },
            { id: 2, result: { decision: "accept" } },
          ]);
          expect(started.refusals()[0]?.[1]).toContain(
            `F5 couldn't read the Git config of ${stage}`,
          );
        } finally {
          await cleanupCodexFixture(started.manager, directory);
        }
      },
    );
  });

  it("removes a stale browser tool flag when resume falls back to a fresh thread", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "codex-browser-fallback-"));
    const binaryPath = path.join(directory, "codex.cjs");
    writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
    const manager = new CodexAppServerManager();
    vi.spyOn(
      manager as unknown as { assertSupportedCodexCliVersion: () => string },
      "assertSupportedCodexCliVersion",
    ).mockReturnValue("0.166.0");
    let resumed = false;
    vi.spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    ).mockImplementation(async (_context, method) => {
      if (method === "thread/resume" && !resumed) {
        resumed = true;
        throw new Error("thread/resume failed: thread not found");
      }
      if (method === "thread/start" || method === "thread/resume")
        return { thread: { id: "fresh-without-tool" } };
      return {};
    });
    try {
      const input = {
        threadId: asThreadId("browser-fallback"),
        cwd: directory,
        runtimeMode: "full-access" as const,
        providerOptions: { codex: { binaryPath } },
      };
      const first = await manager.startSession({
        ...input,
        resumeCursor: { threadId: "missing", f5BrowserResume: true, unrelated: "keep" },
      });
      expect(first.resumeCursor).toMatchObject({
        threadId: "fresh-without-tool",
        unrelated: "keep",
      });
      expect(first.resumeCursor).not.toHaveProperty("f5BrowserResume");
      await manager.startSession({
        ...input,
        resumeCursor: first.resumeCursor,
        browserResume: async () => ({}),
      });
      expect(manager.browserResumeAvailable(input.threadId)).toBe(false);
    } finally {
      await cleanupCodexFixture(manager, directory);
    }
  });
  it.each(["resume pending context", "fall back to a fresh thread"] as const)(
    "sends recovered context when Codex must %s",
    async (scenario) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-recovery-context-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.162.0");
      const requests = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockImplementation(async (_context, method) => {
          if (method === "thread/resume") {
            if (scenario === "fall back to a fresh thread")
              throw new Error("thread/resume failed: thread not found");
            return { thread: { id: "replacement" } };
          }
          if (method === "thread/start") return { thread: { id: "replacement" } };
          if (method === "turn/start") return { turn: { id: "turn" } };
          return {};
        });
      try {
        await manager.startSession({
          threadId: asThreadId("recovery"),
          cwd: directory,
          runtimeMode: "full-access",
          providerOptions: { codex: { binaryPath } },
          resumeCursor:
            scenario === "resume pending context"
              ? { threadId: "replacement", f5ResumedContextPending: true }
              : { threadId: "missing" },
          priorWorkSummary: "Recovered requirement: preserve the user's API",
        });
        await manager.sendTurn({ threadId: asThreadId("recovery"), input: "Continue" });
        const first = requests.mock.calls.find((call) => call[1] === "turn/start")?.[2];
        expect(additionalContextText(first)).toContain("Recovered requirement");
        if (scenario === "fall back to a fresh thread") {
          expect(requests.mock.calls.map((call) => call[1])).toContain("thread/start");
        }
      } finally {
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  it("unarchives an archived Codex session and resumes it instead of starting fresh", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "codex-archived-resume-"));
    const binaryPath = path.join(directory, "codex.cjs");
    writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
    const manager = new CodexAppServerManager();
    vi.spyOn(
      manager as unknown as { assertSupportedCodexCliVersion: () => string },
      "assertSupportedCodexCliVersion",
    ).mockReturnValue("0.162.0");
    let resumes = 0;
    const requests = vi
      .spyOn(
        manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
        "sendRequest",
      )
      .mockImplementation(async (_context, method) => {
        if (method === "thread/resume" && resumes++ === 0)
          throw new Error(
            "thread/resume failed: session archived-thread is archived. Run `codex unarchive archived-thread`.",
          );
        if (method === "thread/resume") return { thread: { id: "archived-thread" } };
        return {};
      });
    try {
      await manager.startSession({
        threadId: asThreadId("archived"),
        cwd: directory,
        runtimeMode: "full-access",
        providerOptions: { codex: { binaryPath } },
        resumeCursor: { threadId: "archived-thread" },
      });
      const methods = requests.mock.calls.map((call) => call[1]);
      expect(methods).toContain("thread/unarchive");
      expect(methods).not.toContain("thread/start");
      expect(methods.filter((method) => method === "thread/resume")).toHaveLength(2);
      expect(requests.mock.calls.find((call) => call[1] === "thread/unarchive")?.[2]).toEqual({
        threadId: "archived-thread",
      });
    } finally {
      await cleanupCodexFixture(manager, directory);
    }
  });

  it.each(["empty", "failed"])(
    "isolates the catalog when a second session has %s model/list",
    async (response) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-catalog-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
      const manager = new CodexAppServerManager();
      const events: ProviderEvent[] = [];
      manager.on("event", (event) => events.push(event));
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => void },
        "assertSupportedCodexCliVersion",
      ).mockImplementation(() => {});
      let lists = 0;
      vi.spyOn(
        manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
        "sendRequest",
      ).mockImplementation(async (_context, method) => {
        if (method === "model/list") {
          if (lists++ === 0)
            return { data: [{ id: "gpt-6.1-sol", limits: { contextWindowTokens: 872_000 } }] };
          if (response === "failed") throw new Error("model/list unavailable");
          return { data: [] };
        }
        if (method === "thread/start") return { thread: { id: "provider-thread" } };
        return {};
      });
      try {
        for (const id of ["first", "second"]) {
          await manager.startSession({
            threadId: asThreadId(id),
            provider: "codex",
            model: "gpt-6.1-sol",
            cwd: directory,
            runtimeMode: "full-access",
            providerOptions: { codex: { binaryPath } },
          });
        }
        const first = events.find(
          (event) => event.method === "session/configured" && event.threadId === "first",
        );
        const second = events.find(
          (event) => event.method === "session/configured" && event.threadId === "second",
        );
        expect(first?.payload).toMatchObject({ config: { modelContextWindowTokens: 872_000 } });
        expect(second?.payload).toMatchObject({ config: { model: "gpt-6.1-sol" } });
        expect((second!.payload as { config: Record<string, unknown> }).config).not.toHaveProperty(
          "modelContextWindowTokens",
        );
      } finally {
        await cleanupCodexFixture(manager, directory);
      }
    },
  );

  it("uses sixty seconds only for thread open requests", () => {
    expect(codexRequestTimeoutMs("thread/start")).toBe(60_000);
    expect(codexRequestTimeoutMs("thread/resume")).toBe(60_000);
    expect(codexRequestTimeoutMs("turn/start")).toBe(20_000);
  });

  it("enables Codex experimental api capabilities during initialize", () => {
    expect(buildCodexInitializeParams()).toEqual({
      clientInfo: {
        name: "t3code_desktop",
        title: "F5 Desktop",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        mcpServerOpenaiFormElicitation: false,
        optOutNotificationMethods: ["hook/started"],
      },
    });
  });

  it("emits session/startFailed when resolving cwd throws before process launch", async () => {
    const manager = new CodexAppServerManager();
    const events: Array<{ method: string; kind: string; message?: string }> = [];
    manager.on("event", (event) => {
      events.push({
        method: event.method,
        kind: event.kind,
        ...(event.message ? { message: event.message } : {}),
      });
    });

    const processCwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("cwd missing");
    });
    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-1"),
          provider: "codex",
          runtimeMode: "full-access",
        }),
      ).rejects.toThrow("cwd missing");
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        method: "session/startFailed",
        kind: "error",
        message: "cwd missing",
      });
    } finally {
      processCwd.mockRestore();
      manager.stopAll();
    }
  });

  it("fails fast with an upgrade message when codex is below the minimum supported version", async () => {
    const manager = new CodexAppServerManager();
    const events: Array<{ method: string; kind: string; message?: string }> = [];
    manager.on("event", (event) => {
      events.push({
        method: event.method,
        kind: event.kind,
        ...(event.message ? { message: event.message } : {}),
      });
    });

    const versionCheck = vi
      .spyOn(
        manager as unknown as {
          assertSupportedCodexCliVersion: (input: {
            binaryPath: string;
            cwd: string;
            homePath?: string;
          }) => void;
        },
        "assertSupportedCodexCliVersion",
      )
      .mockImplementation(() => {
        throw new Error(
          "Codex CLI v0.36.0 is too old for F5. Upgrade to v0.37.0 or newer and restart F5.",
        );
      });

    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-1"),
          provider: "codex",
          runtimeMode: "full-access",
        }),
      ).rejects.toThrow(
        "Codex CLI v0.36.0 is too old for F5. Upgrade to v0.37.0 or newer and restart F5.",
      );
      expect(versionCheck).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        {
          method: "session/startFailed",
          kind: "error",
          message:
            "Codex CLI v0.36.0 is too old for F5. Upgrade to v0.37.0 or newer and restart F5.",
        },
      ]);
    } finally {
      versionCheck.mockRestore();
      manager.stopAll();
    }
  });
});

describe("sendTurn", () => {
  it.each(["ready", "error"])("replaces a leftover turn id from a %s session", async (status) => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness();
    updateSession.mockRestore();
    context.session.status = status;
    context.session.activeTurnId = TurnId.makeUnsafe("turn_dead");
    sendRequest.mockResolvedValueOnce({ turn: { id: "turn_live" } });
    await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "retry" });
    expect(context.session.activeTurnId).toBe("turn_live");
    await manager.interruptTurn(asThreadId("thread_1"), context.session.activeTurnId);
    expect(sendRequest).toHaveBeenLastCalledWith(context, "turn/interrupt", {
      threadId: "thread_1",
      turnId: "turn_live",
    });
  });

  it("Stop interrupts the running turn after a queued follow-up is accepted", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness();
    updateSession.mockRestore();
    sendRequest.mockImplementation(async (_context, method, params) => {
      if (method === "turn/start") {
        return { turn: { id: context.session.activeTurnId ? "turn_queued" : "turn_running" } };
      }
      if (method === "turn/interrupt") {
        expect(params).toEqual({ threadId: "thread_1", turnId: "turn_running" });
        return {};
      }
      throw new Error("Unexpected method: " + method);
    });
    const first = await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "work" });
    expect(first.turnId).toBe("turn_running");
    const queued = await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "next" });
    expect(queued.turnId).toBe("turn_queued");
    expect(context.session.activeTurnId).toBe("turn_running");
    await manager.interruptTurn(asThreadId("thread_1"), first.turnId);
    expect(sendRequest).toHaveBeenLastCalledWith(context, "turn/interrupt", {
      threadId: "thread_1",
      turnId: "turn_running",
    });
  });

  it("steers the active native turn without starting another turn", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.activeTurnId = TurnId.makeUnsafe("turn_busy");
    sendRequest.mockResolvedValueOnce({ turnId: "turn_busy" });
    await expect(
      manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Add coverage",
        expectedTurnId: context.session.activeTurnId,
      }),
    ).resolves.toEqual({ threadId: "thread_1", turnId: "turn_busy" });
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/steer", {
      threadId: "thread_1",
      input: [{ type: "text", text: "Add coverage", text_elements: [] }],
      expectedTurnId: "turn_busy",
    });
  });

  it("rejects a stale steer before native delivery", async () => {
    const { manager, sendRequest } = createSendTurnHarness();
    await expect(
      manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Add coverage",
        expectedTurnId: TurnId.makeUnsafe("turn_busy"),
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it.each([
    {
      description: "omits the previous limit when the new model has no catalog limit",
      limit: undefined,
    },
    { description: "uses the new model's reported catalog limit", limit: 872_000 },
  ])("$description", async ({ limit }) => {
    const { manager, context, updateSession } = createSendTurnHarness({
      modelContextWindowTokens: 400_000,
    });
    updateSession.mockRestore();
    context.modelContextWindowCatalog.set("gpt-5.3-codex", 400_000);
    if (limit !== undefined) context.modelContextWindowCatalog.set("gpt-6.1-sol", limit);
    const events: ProviderEvent[] = [];
    manager.on("event", (event) => events.push(event));
    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Switch",
      model: "gpt-6.1-sol",
    });
    const expected = {
      model: "gpt-6.1-sol",
      cwd: "/tmp/project",
      effort: "high",
      ...(limit !== undefined ? { modelContextWindowTokens: limit } : {}),
    };
    expect(context.configuredBase).toEqual(expected);
    expect(context.session.model).toBe("gpt-6.1-sol");
    expect(events.find((event) => event.method === "session/configured")?.payload).toEqual({
      config: {
        ...expected,
        runtimeInfo: normalizeProviderRuntimeInfo({ model: "gpt-6.1-sol" }, expected),
      },
    });
  });

  it("preserves the previous model and limit when turn/start fails", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness({
      modelContextWindowTokens: 400_000,
    });
    updateSession.mockRestore();
    sendRequest.mockRejectedValueOnce(new Error("model unavailable"));
    await expect(
      manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Switch", model: "gpt-6.1-sol" }),
    ).rejects.toThrow("model unavailable");
    expect(context.session.model).toBe("gpt-5.3-codex");
    expect(context.configuredBase).toEqual({
      model: "gpt-5.3-codex",
      modelContextWindowTokens: 400_000,
      cwd: "/tmp/project",
    });
  });

  it("sends text and image user input items to turn/start", async () => {
    const { manager, context, requireSession, sendRequest, updateSession } =
      createSendTurnHarness();
    const today = currentDate();

    const result = await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Inspect this image",
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3",
      serviceTier: "fast",
      effort: "high",
    });

    expect(result).toEqual({
      threadId: "thread_1",
      turnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Inspect this image",
          text_elements: [],
        },
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3-codex",
      serviceTier: "fast",
      effort: "high",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "high",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "default",
        currentDate: today,
        model: "gpt-5.3-codex",
        effort: "high",
      }),
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "running",
      model: "gpt-5.3-codex",
      activeTurnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
  });

  it("supports image-only turns", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    const today = currentDate();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,BBBB",
        },
      ],
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "image",
          url: "data:image/png;base64,BBBB",
        },
      ],
      model: "gpt-5.3-codex",
      effort: "high",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "high",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "default",
        currentDate: today,
        model: "gpt-5.3-codex",
        effort: "high",
      }),
    });
  });

  it("falls back to the shared Codex default when the session has no explicit model", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness();
    const today = currentDate();
    delete (context.session as { model?: string }).model;

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Continue the work",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Continue the work",
          text_elements: [],
        },
      ],
      model: DEFAULT_MODEL_BY_PROVIDER.codex,
      effort: "high",
      collaborationMode: {
        mode: "default",
        settings: {
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          reasoning_effort: "high",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "default",
        currentDate: today,
        model: DEFAULT_MODEL_BY_PROVIDER.codex,
        effort: "high",
      }),
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "running",
      model: DEFAULT_MODEL_BY_PROVIDER.codex,
      activeTurnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
  });

  it("sends explicit Astra selections and clamps ultra to max everywhere", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Use Astra",
      model: "gpt-6-astra",
      effort: "ultra",
    });

    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({
        model: "gpt-6-astra",
        effort: "max",
        collaborationMode: expect.objectContaining({
          settings: expect.objectContaining({
            model: "gpt-6-astra",
            reasoning_effort: "max",
          }),
        }),
      }),
    );
  });

  it("passes ultra through for the default GPT-6.1 Sol selection", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    delete (context.session as { model?: string }).model;

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Use the default model",
      effort: "ultra",
    });

    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({
        model: "gpt-6.1-sol",
        effort: "ultra",
        collaborationMode: expect.objectContaining({
          settings: expect.objectContaining({
            model: "gpt-6.1-sol",
            reasoning_effort: "ultra",
          }),
        }),
      }),
    );
  });

  describe("effort and service tier resolution", () => {
    const account = { type: "unknown" as const, planType: null, sparkEnabled: false };
    const reportedEfforts = (defaultEffort: string) =>
      new Map([
        [
          "gpt-5.3-codex",
          {
            source: "reported" as const,
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select" as const,
                options: ["low", "medium", "high"].map((id) => ({
                  id,
                  label: id,
                  ...(id === defaultEffort ? { isDefault: true } : {}),
                })),
              },
            ],
          },
        ],
      ]);
    const build = (
      input: Partial<Parameters<typeof buildCodexTurnStartParams>[0]>,
      state: Partial<Parameters<typeof buildCodexTurnStartParams>[1]> = {},
    ) =>
      buildCodexTurnStartParams(
        { threadId: asThreadId("thread_1"), input: "Go", model: "gpt-5.3-codex", ...input },
        { providerThreadId: "thread_1", account, ...state },
      );

    it("restates the read-only sandbox on every turn of a workflow stage", () => {
      expect(build({}, { workflowExecutionProfile: "unattended-readonly" })).toMatchObject({
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      });
      const ordinary = build({});
      expect(ordinary).not.toHaveProperty("sandboxPolicy");
      expect(ordinary).not.toHaveProperty("approvalPolicy");
    });

    it("restates the unsandboxed, always-asking policy on every turn of a policy stage", () => {
      expect(
        build(
          {},
          { workflowExecutionProfile: "unattended-readonly", readOnlyMode: "ask-every-command" },
        ),
      ).toMatchObject({
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      });
    });

    it("sends the model default when no effort is given", () => {
      const params = build({});
      expect(params.effort).toBe("high");
      expect(params.collaborationMode?.settings.reasoning_effort).toBe("high");
    });
    it("sends Cyber Access each turn only for a reported eligible model", () => {
      const capabilities = createReportedCodexModelCapabilities({
        model: "gpt-5.3-codex",
        availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
      });
      const state = { reportedModelCapabilities: new Map([["gpt-5.3-codex", capabilities]]) };
      expect(build({}, state).cyberAccessProgram).toBe("standard");
      expect(build({ cyberAccessProgram: "daybreakRed" }, state).cyberAccessProgram).toBe(
        "standard",
      );
      expect(build({ cyberAccessProgram: "daybreakBlue" }, state).cyberAccessProgram).toBe(
        "daybreakBlue",
      );
      expect(build({ cyberAccessProgram: "daybreakBlue" }).cyberAccessProgram).toBeUndefined();
    });

    it("uses the reported default effort", () => {
      const params = build({}, { reportedModelCapabilities: reportedEfforts("medium") });
      expect(params.effort).toBe("medium");
      expect(params.collaborationMode?.settings.reasoning_effort).toBe("medium");
    });

    it("omits effort and sends a null reasoning effort when the model takes none", () => {
      const params = build(
        { effort: "high" },
        {
          reportedModelCapabilities: new Map([
            ["gpt-5.3-codex", { source: "reported" as const, supportsEffort: false }],
          ]),
        },
      );
      expect(params).not.toHaveProperty("effort");
      expect(params.collaborationMode?.settings.reasoning_effort).toBeNull();
    });

    it("keeps an explicit supported effort", () => {
      const params = build({ effort: "low" });
      expect(params.effort).toBe("low");
      expect(params.collaborationMode?.settings.reasoning_effort).toBe("low");
    });

    it("downgrades an unsupported effort", () => {
      const params = build(
        { effort: "xhigh" },
        { reportedModelCapabilities: reportedEfforts("medium") },
      );
      expect(params.effort).toBe("high");
      expect(params.collaborationMode?.settings.reasoning_effort).toBe("high");
    });

    it("preserves native project/profile tiers and clears any tier F5 explicitly applied", async () => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      const tierSent = () => {
        const params = sendRequest.mock.calls.at(-1)?.[2] as Record<string, unknown>;
        return Object.hasOwn(params, "serviceTier") ? params.serviceTier : "omitted";
      };
      // Fast never enabled: a tier from the user's config.toml is left alone.
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBe("omitted");
      // Native config (including a project Standard override of global Fast)
      // is authoritative when F5 has not applied a tier.
      await manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Continue",
        model: "gpt-test",
      });
      expect(tierSent()).toBe("omitted");

      // Explicit Standard must override an inherited global Fast tier immediately.
      await manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Go",
        serviceTier: "default",
      });
      expect(tierSent()).toBe("default");
      // A native continuation without Codex options keeps that explicit Standard.
      await manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Continue",
        model: "gpt-test",
      });
      expect(tierSent()).toBe("omitted");
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBeNull();
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBe("omitted");

      await manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Go",
        serviceTier: "fast",
      });
      expect(tierSent()).toBe("fast");
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBeNull();
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBe("omitted");

      // A thread started with fast is cleared by the first fast-off turn.
      (context as { serviceTierApplied?: boolean }).serviceTierApplied = true;
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Go", serviceTier: null });
      expect(tierSent()).toBeNull();
    });

    it("never asks for a reasoning summary", () => {
      expect(build({ effort: "low", serviceTier: "fast" })).not.toHaveProperty("summary");
      expect(build({})).not.toHaveProperty("summary");
    });
  });

  it("passes Codex plan mode as a collaboration preset on turn/start", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    const today = currentDate();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan the work",
      interactionMode: "plan",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Plan the work",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
      effort: "high",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "high",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "plan",
        currentDate: today,
        model: "gpt-5.3-codex",
        effort: "high",
      }),
    });
  });

  it("passes Codex default mode as a collaboration preset on turn/start", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    const today = currentDate();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "PLEASE IMPLEMENT THIS PLAN:\n- step 1",
      interactionMode: "default",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "PLEASE IMPLEMENT THIS PLAN:\n- step 1",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
      effort: "high",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "high",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "default",
        currentDate: today,
        model: "gpt-5.3-codex",
        effort: "high",
      }),
    });
  });

  it("keeps the session model when interaction mode is set without an explicit model", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    const today = currentDate();
    context.session.model = "gpt-5.2-codex";

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan this with my current session model",
      interactionMode: "plan",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Plan this with my current session model",
          text_elements: [],
        },
      ],
      model: "gpt-5.2-codex",
      effort: "high",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.2-codex",
          reasoning_effort: "high",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
      additionalContext: buildCodexAdditionalContext({
        interactionMode: "plan",
        currentDate: today,
        model: "gpt-5.2-codex",
        effort: "high",
      }),
    });
  });

  it("includes resumed context only on the first Codex turn", async () => {
    const { manager, sendRequest } = createSendTurnHarness({
      instructionContext: {
        projectTitle: "F3 Code",
        threadTitle: "Recovery thread",
        turnCount: 5,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
        priorWorkSummary: "Summary:\nPrevious work",
        restoredTasks: ["[pending] Finish the patch"],
      },
    });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Continue the work",
    });
    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Continue again",
    });

    const firstText = additionalContextText(sendRequest.mock.calls[0]?.[2]);
    const secondText = additionalContextText(sendRequest.mock.calls[1]?.[2]);

    expect(firstText).toContain("### Prior Work Summary");
    expect(firstText).toContain("### Restored Task Snapshot");
    expect(secondText).not.toContain("### Prior Work Summary");
    expect(secondText).not.toContain("### Restored Task Snapshot");
  });

  it("delivers pending recovery context on turn/start and clears its persisted marker", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness({
      instructionContext: { priorWorkSummary: "Recovered requirement: preserve the user's API" },
      resumedContextSent: false,
    });
    Object.assign(context.session.resumeCursor, {
      threadId: "replacement",
      f5ResumedContextPending: true,
    });
    updateSession.mockImplementation((_context, updates) => {
      Object.assign(context.session, updates);
    });
    await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Continue" });
    expect(additionalContextText(sendRequest.mock.calls[0]?.[2])).toContain(
      "Recovered requirement",
    );
    expect(context.session.resumeCursor).toEqual({ threadId: "replacement" });
    await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Continue again" });
    expect(additionalContextText(sendRequest.mock.calls[1]?.[2])).not.toContain(
      "Recovered requirement",
    );
  });
  it("omits resumed context when the provider thread was actually resumed", async () => {
    const { manager, sendRequest } = createSendTurnHarness({
      instructionContext: {
        projectTitle: "F3 Code",
        threadTitle: "Recovery thread",
        turnCount: 5,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
        priorWorkSummary: "Summary:\nPrevious work",
        restoredTasks: ["[pending] Finish the patch"],
      },
      resumedContextSent: true,
    });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Continue the work",
    });

    const text = additionalContextText(sendRequest.mock.calls[0]?.[2]);

    expect(text).not.toContain("### Prior Work Summary");
    expect(text).not.toContain("### Restored Task Snapshot");
  });

  it("sends the session's workflow host contract after the mode prompt and in the context", async () => {
    const { manager, sendRequest } = createSendTurnHarness({
      instructionContext: { workflowExecutionProfile: "unattended-readonly" },
    });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan the stage",
      interactionMode: "plan",
    });

    const params = sendRequest.mock.calls[0]![2] as TurnStartContextParams & {
      collaborationMode: { settings: { developer_instructions: string } };
    };
    expect(params.collaborationMode.settings.developer_instructions).toBe(
      buildCodexModeInstructions({
        interactionMode: "plan",
        workflowExecutionProfile: "unattended-readonly",
      }),
    );
    expect(params.collaborationMode.settings.developer_instructions).toContain(
      "No user reply path exists",
    );
    expect(params.additionalContext?.f5_workflow_contract?.value).toContain(
      "No user reply path exists",
    );
  });

  it("keeps only the mode prompt in the collaboration mode", () => {
    // Codex drops `developer_instructions` when the model catalog ships its own
    // mode text, so the shared contract must not depend on it.
    expect(buildCodexModeInstructions({ interactionMode: "plan" })).toBe(
      CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
    );
    expect(buildCodexModeInstructions({ interactionMode: "default" })).toBe(
      CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
    );
    expect(CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS).not.toContain(
      "If the user asks what model you are",
    );
  });

  it("sends the shared Codex contract and runtime context as additional context", async () => {
    const { manager, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Hi" });

    const params = sendRequest.mock.calls[0]?.[2] as TurnStartContextParams;
    for (const entry of Object.values(params.additionalContext ?? {})) {
      expect(entry.kind).toBe("application");
    }
    const text = additionalContextText(params);
    expect(text).toContain("If the user asks what model you are");
    expect(text).toContain("## Codex Runtime Notes");
    expect(text).toContain("- Active model: gpt-5.3-codex");
  });

  it.each([
    ["0.170.0", true],
    ["0.171.0", false],
  ] as const)(
    "restores compacted primary-turn context only when Codex %s needs it",
    async (cliVersion, restores) => {
      const { manager, context, sendRequest } = createSendTurnHarness({
        instructionContext: { priorWorkSummary: "Summary:\nPrevious work" },
      });
      Object.assign(context, { cliVersion });
      sendRequest.mockImplementation(async (_context, method) =>
        method === "turn/start" ? { turn: { id: "turn_1" } } : {},
      );
      await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Continue" });
      const sent = (sendRequest.mock.calls[0]![2] as TurnStartContextParams).additionalContext!;
      sendRequest.mockClear();
      (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("thread_1", context);

      const notify = (threadId: string, type: string) =>
        (
          manager as unknown as {
            handleServerNotification: (context: unknown, notification: unknown) => void;
          }
        ).handleServerNotification(context, {
          method: "item/completed",
          params: { threadId, turnId: "turn_1", item: { type, id: "item_1" } },
        });
      notify("thread_1", "agentMessage");
      notify("child_thread", "contextCompaction");
      expect(sendRequest).not.toHaveBeenCalledWith(
        context,
        "thread/inject_items",
        expect.anything(),
      );

      notify("thread_1", "contextCompaction");
      notify("thread_1", "contextCompaction");
      const complete = (threadId: string, turnId: string) =>
        (
          manager as unknown as {
            handleServerNotification: (context: unknown, notification: unknown) => void;
          }
        ).handleServerNotification(context, {
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      complete("child_thread", "turn_1");
      complete("thread_1", "old_turn");
      expect(sendRequest).not.toHaveBeenCalledWith(
        context,
        "thread/inject_items",
        expect.anything(),
      );
      complete("thread_1", "turn_1");
      complete("thread_1", "turn_1");
      expect(
        sendRequest.mock.calls.filter((call) => call[1] === "thread/inject_items"),
      ).toHaveLength(restores ? 1 : 0);
      if (!restores) return;
      const injectCall = sendRequest.mock.calls.find((call) => call[1] === "thread/inject_items");
      const injected = injectCall?.[2] as {
        threadId: string;
        items: Array<{ type: string; role: string; content: Array<{ text: string }> }>;
      };
      expect(injected.threadId).toBe("thread_1");
      const expectedKeys = Object.keys(sent).filter((key) => !key.startsWith("f5_resumed_context"));
      expect(injected.items).toEqual(
        expectedKeys.map((key) => ({
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: `<${key}>${sent[key]!.value}</${key}>` }],
        })),
      );
      expect(JSON.stringify(injected)).not.toContain("Previous work");
    },
  );

  it("rejects empty turn input", async () => {
    const { manager } = createSendTurnHarness();

    await expect(
      manager.sendTurn({
        threadId: asThreadId("thread_1"),
      }),
    ).rejects.toThrow("Turn input must include text or attachments.");
  });
});

describe("skills refresh", () => {
  it("emits a follow-up session/configured event with slashCommands after Codex skills load", async () => {
    const { manager, context, sendRequest, emitEvent } = createSkillsRefreshHarness();

    sendRequest.mockResolvedValue({
      data: [
        {
          cwd: "/tmp/project",
          skills: [
            {
              name: "review",
              description: "Review the current diff in detail",
              interface: {
                shortDescription: "Review the diff",
              },
              enabled: true,
            },
          ],
        },
      ],
    });

    (
      manager as unknown as {
        emitSessionConfigured: (context: unknown, config: Record<string, unknown>) => void;
      }
    ).emitSessionConfigured(context, {
      model: "gpt-5.3-codex",
    });

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: false });

    expect(emitEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "session/configured",
        payload: {
          config: {
            model: "gpt-5.3-codex",
            runtimeInfo: { requested: {}, effective: { model: "gpt-5.3-codex" } },
          },
        },
      }),
    );
    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "skills/list",
      {
        cwds: ["/tmp/project"],
        forceReload: false,
      },
      5_000,
    );
    expect(context.skillsLoaded).toBe(true);
    expect(context.availableSkills).toEqual([
      {
        name: "review",
        description: "Review the diff",
      },
    ]);
    expect(emitEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "session/configured",
        payload: {
          config: {
            model: "gpt-5.3-codex",
            runtimeInfo: { requested: {}, effective: { model: "gpt-5.3-codex" } },
            slashCommands: [
              {
                name: "review",
                description: "Review the diff",
              },
            ],
          },
        },
      }),
    );
  });

  it("retries the initial skills refresh once after a startup failure", async () => {
    vi.useFakeTimers();
    try {
      const { manager, context, sendRequest } = createSkillsRefreshHarness();

      sendRequest.mockRejectedValueOnce(new Error("skills/list timed out")).mockResolvedValueOnce({
        data: [
          {
            cwd: "/tmp/project",
            skills: [
              {
                name: "review",
                description: "Review the diff",
                enabled: true,
              },
            ],
          },
        ],
      });

      (
        manager as unknown as {
          scheduleSkillsRefresh: (
            context: unknown,
            options: { readonly forceReload: boolean },
          ) => void;
        }
      ).scheduleSkillsRefresh(context, { forceReload: false });

      await Promise.resolve();
      expect(sendRequest).toHaveBeenCalledTimes(1);
      expect(context.initialSkillsRetryAttempted).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);

      expect(context.initialSkillsRetryAttempted).toBe(true);
      expect(context.skillsLoaded).toBe(true);
      expect(context.availableSkills).toEqual([
        {
          name: "review",
          description: "Review the diff",
        },
      ]);
      expect(sendRequest).toHaveBeenNthCalledWith(
        2,
        context,
        "skills/list",
        {
          cwds: ["/tmp/project"],
          forceReload: true,
        },
        5_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops Codex skills that cannot round-trip through the slash UI", async () => {
    const { manager, context, sendRequest, emitEvent } = createSkillsRefreshHarness();

    sendRequest.mockResolvedValue({
      data: [
        {
          cwd: "/tmp/project",
          skills: [
            {
              name: "review diff",
              description: "Contains whitespace",
              enabled: true,
            },
            {
              name: "$review",
              description: "Contains a sigil",
              enabled: true,
            },
            {
              name: "Plan",
              description: "Collides with a reserved host command",
              enabled: true,
            },
            {
              name: "review",
              description: "Review the diff",
              enabled: true,
            },
          ],
        },
      ],
    });

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: false });

    expect(context.availableSkills).toEqual([
      {
        name: "review",
        description: "Review the diff",
      },
    ]);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "session/configured",
        payload: {
          config: {
            model: "gpt-5.3-codex",
            runtimeInfo: { requested: {}, effective: { model: "gpt-5.3-codex" } },
            slashCommands: [
              {
                name: "review",
                description: "Review the diff",
              },
            ],
          },
        },
      }),
    );
  });

  it("coalesces skills/changed notifications while a refresh is already running", () => {
    const { manager, context } = createSkillsRefreshHarness();
    const scheduleSkillsRefresh = vi
      .spyOn(
        manager as unknown as {
          scheduleSkillsRefresh: (
            context: unknown,
            options: { readonly forceReload: boolean },
          ) => void;
        },
        "scheduleSkillsRefresh",
      )
      .mockImplementation(() => {});

    context.skillRefreshInFlight = true;

    (
      manager as unknown as {
        handleServerNotification: (
          context: unknown,
          notification: { method: string; params?: unknown },
        ) => void;
      }
    ).handleServerNotification(context, {
      method: "skills/changed",
      params: {},
    });

    expect(context.skillRefreshPending).toBe(true);
    expect(scheduleSkillsRefresh).not.toHaveBeenCalled();
  });

  it("does not emit redundant config updates when Codex skills are unchanged", async () => {
    const { manager, context, sendRequest, emitEvent } = createSkillsRefreshHarness();

    sendRequest.mockResolvedValue({
      data: [
        {
          cwd: "/tmp/project",
          skills: [
            {
              name: "review",
              description: "Review the diff",
              enabled: true,
            },
          ],
        },
      ],
    });

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: false });

    emitEvent.mockClear();

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: true });

    expect(emitEvent).not.toHaveBeenCalled();
  });

  it("emits slashCommands: [] when Codex skills are later cleared", async () => {
    const { manager, context, sendRequest, emitEvent } = createSkillsRefreshHarness();

    sendRequest
      .mockResolvedValueOnce({
        data: [
          {
            cwd: "/tmp/project",
            skills: [
              {
                name: "review",
                description: "Review the diff",
                enabled: true,
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        data: [
          {
            cwd: "/tmp/project",
            skills: [],
          },
        ],
      });

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: false });

    emitEvent.mockClear();

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: true });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "session/configured",
        payload: {
          config: {
            model: "gpt-5.3-codex",
            runtimeInfo: { requested: {}, effective: { model: "gpt-5.3-codex" } },
            slashCommands: [],
          },
        },
      }),
    );
  });

  it("bails out before updating skills when the session has been torn down", async () => {
    const { manager, context, sendRequest, emitEvent } = createSkillsRefreshHarness();

    sendRequest.mockImplementation(async () => {
      (
        manager as unknown as {
          sessions: Map<ThreadId, unknown>;
        }
      ).sessions.delete(context.session.threadId);
      return {
        data: [
          {
            cwd: "/tmp/project",
            skills: [
              {
                name: "review",
                description: "Review the diff",
                enabled: true,
              },
            ],
          },
        ],
      };
    });

    await (
      manager as unknown as {
        runSkillsRefresh: (
          context: unknown,
          options: { readonly forceReload: boolean },
        ) => Promise<void>;
      }
    ).runSkillsRefresh(context, { forceReload: false });

    expect(context.skillsLoaded).toBe(false);
    expect(emitEvent).not.toHaveBeenCalled();
  });
});

describe("Codex collaboration notification routing", () => {
  it("drops command notifications after the native thread closes", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        threadId: asThreadId("thread-parent"),
        resumeCursor: { threadId: "parent" },
        status: "ready",
      },
    };
    const internals = manager as unknown as {
      emitEvent: (...args: unknown[]) => void;
      updateSession: (context: unknown, patch: { status: string }) => void;
      handleServerNotification: (
        context: unknown,
        notification: { method: string; params: unknown },
      ) => void;
    };
    const emit = vi.spyOn(internals, "emitEvent").mockImplementation(() => {});
    vi.spyOn(internals, "updateSession").mockImplementation((_context, patch) => {
      Object.assign(context.session, patch);
    });
    const command = {
      threadId: "parent",
      turnId: "settled-turn",
      item: { type: "commandExecution", id: "command" },
    };
    internals.handleServerNotification(context, {
      method: "thread/closed",
      params: { threadId: "unrelated" },
    });
    internals.handleServerNotification(context, { method: "item/started", params: command });
    internals.handleServerNotification(context, {
      method: "thread/closed",
      params: { threadId: "parent" },
    });
    internals.handleServerNotification(context, { method: "item/completed", params: command });
    internals.handleServerNotification(context, {
      method: "item/commandExecution/outputDelta",
      params: { threadId: "parent", turnId: "settled-turn", itemId: "command", delta: "late" },
    });
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ method: "item/started" }),
      expect.objectContaining({ method: "thread/closed" }),
    ]);
  });

  it.each([
    { threadSource: "memory_consolidation" },
    { source: { subAgent: "memory_consolidation" } },
  ])("ignores memory consolidation before a primary provider thread is known: %j", (source) => {
    const manager = new CodexAppServerManager();
    const context = { session: { threadId: asThreadId("thread-parent") } };
    const emit = vi
      .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
      .mockImplementation(() => {});
    const handle = (
      manager as unknown as {
        handleServerNotification: (
          context: unknown,
          notification: { method: string; params: unknown },
        ) => void;
      }
    ).handleServerNotification.bind(manager);
    handle(context, { method: "thread/started", params: { thread: { id: "memory", ...source } } });
    handle(context, {
      method: "item/agentMessage/delta",
      params: { threadId: "memory", delta: "internal memory" },
    });
    handle(context, {
      method: "turn/completed",
      params: { threadId: "memory", turn: { id: "background" } },
    });
    handle(context, { method: "thread/closed", params: { threadId: "memory" } });
    expect(emit).not.toHaveBeenCalled();
    handle(context, {
      method: "item/agentMessage/delta",
      params: { threadId: "conversation", delta: "hello" },
    });
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ textDelta: "hello" }));
  });

  it("ignores notifications emitted for auxiliary provider threads", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "running",
        threadId: asThreadId("thread-parent"),
        runtimeMode: "full-access",
        resumeCursor: { threadId: "provider-thread-parent" },
        activeTurnId: "turn-parent",
        createdAt: "2026-08-19T20:00:00.000Z",
        updatedAt: "2026-08-19T20:00:00.000Z",
      },
    };
    const emitEvent = vi
      .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
      .mockImplementation(() => {});
    const updateSession = vi
      .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
      .mockImplementation(() => {});
    const handleNotification = (
      manager as unknown as {
        handleServerNotification: (
          context: unknown,
          notification: { method: string; params?: unknown },
        ) => void;
      }
    ).handleServerNotification.bind(manager);

    handleNotification(context, {
      method: "turn/started",
      params: {
        threadId: "provider-thread-child",
        turn: { id: "turn-child" },
      },
    });
    handleNotification(context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "provider-thread-child",
        turnId: "turn-child",
        delta: "child output",
      },
    });

    expect(emitEvent).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();

    handleNotification(context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "provider-thread-parent",
        turnId: "turn-parent",
        delta: "parent output",
      },
    });

    expect(emitEvent).toHaveBeenCalledOnce();
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/agentMessage/delta",
        turnId: "turn-parent",
        textDelta: "parent output",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe("runOneOffPrompt", () => {
  it.each([undefined, "hide", "block", "show", "unknown"])(
    "honors final presentation in one-off results (%s)",
    async (mode) => {
      const manager = new CodexAppServerManager();
      const stopSession = vi
        .spyOn(manager, "stopSession")
        .mockImplementation(() => undefined as void);
      vi.spyOn(manager, "startSession").mockImplementation(async (input) => ({
        provider: "codex",
        status: "ready",
        runtimeMode: input.runtimeMode,
        threadId: input.threadId,
        cwd: input.cwd,
        createdAt: "2026-04-08T10:00:00.000Z",
        updatedAt: "2026-04-08T10:00:00.000Z",
      }));
      vi.spyOn(manager, "sendTurn").mockImplementation(async (input) => {
        queueMicrotask(() => {
          manager.emit("event", {
            id: asEventId(randomUUID()),
            kind: "notification",
            provider: "codex",
            threadId: input.threadId,
            itemId: ProviderItemId.makeUnsafe("earlier-item"),
            createdAt: "2026-04-08T10:00:01.000Z",
            method: "item/agentMessage/delta",
            textDelta: "earlier contribution\n",
          });
          manager.emit("event", {
            id: asEventId(`evt-${randomUUID()}`),
            kind: "notification",
            provider: "codex",
            threadId: input.threadId,
            createdAt: "2026-04-08T10:00:01.000Z",
            method: "item/agentMessage/delta",
            textDelta: "hello world",
            itemId: ProviderItemId.makeUnsafe("moderated-item"),
            payload: {
              delta: "hello world",
            },
          });
          if (mode)
            manager.emit("event", {
              id: asEventId(randomUUID()),
              kind: "notification",
              provider: "codex",
              threadId: input.threadId,
              createdAt: "2026-04-08T10:00:02.000Z",
              method: "item/completed",
              itemId: ProviderItemId.makeUnsafe("moderated-item"),
              payload: {
                item: {
                  type: "agentMessage",
                  text: "final response",
                  moderation: {
                    moderated: true,
                    display: { mode, version: mode === "unknown" ? 2 : 1 },
                  },
                },
              },
            });
          manager.emit("event", {
            id: asEventId(`evt-${randomUUID()}`),
            kind: "notification",
            provider: "codex",
            threadId: input.threadId,
            createdAt: "2026-04-08T10:00:02.000Z",
            method: "turn/completed",
            payload: {
              turn: {
                status: "completed",
              },
            },
          });
        });

        return {
          threadId: input.threadId,
          turnId: "turn-one-off" as never,
        };
      });

      const text = await manager.runOneOffPrompt({
        prompt: "Summarize the thread",
        cwd: "/tmp/project",
        model: "gpt-5.3-codex",
        effort: "low",
        timeoutMs: 1_000,
      });

      expect(text).toBe(
        "earlier contribution\n" +
          (mode === undefined
            ? "hello world"
            : mode === "show"
              ? "final response"
              : mode === "hide"
                ? "Codex has replaced this response with a wellbeing support notice."
                : "Codex blocked this response."),
      );
      expect(manager.startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: expect.stringMatching(/^one-off:/),
          runtimeMode: "approval-required",
          cwd: "/tmp/project",
          model: "gpt-5.3-codex",
        }),
      );
      expect(manager.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: expect.stringMatching(/^one-off:/),
          input: "Summarize the thread",
          effort: "low",
        }),
      );
      expect(stopSession).toHaveBeenCalledWith(expect.stringMatching(/^one-off:/));

      await manager.runOneOffPrompt({ prompt: "No effort", timeoutMs: 1_000 });
      expect(manager.sendTurn).toHaveBeenLastCalledWith(
        expect.objectContaining({ input: "No effort", effort: "medium" }),
      );
    },
  );

  it("fails when the synthetic turn completes without assistant text", async () => {
    const manager = new CodexAppServerManager();
    vi.spyOn(manager, "stopSession").mockImplementation(() => undefined as void);
    vi.spyOn(manager, "startSession").mockImplementation(async (input) => ({
      provider: "codex",
      status: "ready",
      runtimeMode: input.runtimeMode,
      threadId: input.threadId,
      createdAt: "2026-04-08T10:00:00.000Z",
      updatedAt: "2026-04-08T10:00:00.000Z",
    }));
    vi.spyOn(manager, "sendTurn").mockImplementation(async (input) => {
      queueMicrotask(() => {
        manager.emit("event", {
          id: asEventId(`evt-${randomUUID()}`),
          kind: "notification",
          provider: "codex",
          threadId: input.threadId,
          createdAt: "2026-04-08T10:00:02.000Z",
          method: "turn/completed",
          payload: {
            turn: {
              status: "completed",
            },
          },
        });
      });
      return {
        threadId: input.threadId,
        turnId: "turn-one-off" as never,
      };
    });

    await expect(
      manager.runOneOffPrompt({
        prompt: "Summarize the thread",
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow("Codex one-off prompt completed without returning any assistant text.");
  });

  it("falls back to final assistant text snapshots when no deltas are streamed", async () => {
    const manager = new CodexAppServerManager();
    vi.spyOn(manager, "stopSession").mockImplementation(() => undefined as void);
    vi.spyOn(manager, "startSession").mockImplementation(async (input) => ({
      provider: "codex",
      status: "ready",
      runtimeMode: input.runtimeMode,
      threadId: input.threadId,
      createdAt: "2026-04-08T10:00:00.000Z",
      updatedAt: "2026-04-08T10:00:00.000Z",
    }));
    vi.spyOn(manager, "sendTurn").mockImplementation(async (input) => {
      queueMicrotask(() => {
        manager.emit("event", {
          id: asEventId(`evt-${randomUUID()}`),
          kind: "notification",
          provider: "codex",
          threadId: input.threadId,
          createdAt: "2026-04-08T10:00:01.000Z",
          method: "item/completed",
          payload: {
            item: {
              text: "final snapshot text",
            },
          },
        });
        manager.emit("event", {
          id: asEventId(`evt-${randomUUID()}`),
          kind: "notification",
          provider: "codex",
          threadId: input.threadId,
          createdAt: "2026-04-08T10:00:02.000Z",
          method: "turn/completed",
          payload: {
            turn: {
              status: "completed",
            },
          },
        });
      });

      return {
        threadId: input.threadId,
        turnId: "turn-one-off" as never,
      };
    });

    await expect(
      manager.runOneOffPrompt({
        prompt: "Summarize the thread",
        timeoutMs: 1_000,
      }),
    ).resolves.toBe("final snapshot text");
  });

  it("rejects non-completed terminal turn statuses", async () => {
    const manager = new CodexAppServerManager();
    vi.spyOn(manager, "stopSession").mockImplementation(() => undefined as void);
    vi.spyOn(manager, "startSession").mockImplementation(async (input) => ({
      provider: "codex",
      status: "ready",
      runtimeMode: input.runtimeMode,
      threadId: input.threadId,
      createdAt: "2026-04-08T10:00:00.000Z",
      updatedAt: "2026-04-08T10:00:00.000Z",
    }));
    vi.spyOn(manager, "sendTurn").mockImplementation(async (input) => {
      queueMicrotask(() => {
        manager.emit("event", {
          id: asEventId(`evt-${randomUUID()}`),
          kind: "notification",
          provider: "codex",
          threadId: input.threadId,
          createdAt: "2026-04-08T10:00:02.000Z",
          method: "turn/completed",
          payload: {
            turn: {
              status: "cancelled",
            },
          },
        });
      });
      return {
        threadId: input.threadId,
        turnId: "turn-one-off" as never,
      };
    });

    await expect(
      manager.runOneOffPrompt({
        prompt: "Summarize the thread",
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow("Unexpected Codex one-off prompt status: cancelled.");
  });

  it("times out if the synthetic turn never completes", async () => {
    const manager = new CodexAppServerManager();
    vi.spyOn(manager, "stopSession").mockImplementation(() => undefined as void);
    vi.spyOn(manager, "startSession").mockImplementation(async (input) => ({
      provider: "codex",
      status: "ready",
      runtimeMode: input.runtimeMode,
      threadId: input.threadId,
      createdAt: "2026-04-08T10:00:00.000Z",
      updatedAt: "2026-04-08T10:00:00.000Z",
    }));
    vi.spyOn(manager, "sendTurn").mockResolvedValue({
      threadId: asThreadId("one-off:test"),
      turnId: "turn-one-off" as never,
    });

    await expect(
      manager.runOneOffPrompt({
        prompt: "Summarize the thread",
        timeoutMs: 10,
      }),
    ).rejects.toThrow("Timed out waiting for Codex one-off prompt completion after 10ms.");
  });
});

describe("runOneOffPrompt warm app-server reuse", () => {
  function createOneOffPoolHarness(options?: {
    readonly failPrompt?: (prompt: string) => boolean;
    readonly beforeAnswer?: (prompt: string) => ReadonlyArray<Notification>;
    readonly afterCompleted?: (
      prompt: string,
      providerThreadId: string,
    ) => ReadonlyArray<Notification>;
  }) {
    const manager = new CodexAppServerManager();
    const sessions = (manager as unknown as { sessions: Map<string, Record<string, unknown>> })
      .sessions;
    let providerThreadCounter = 0;
    const startSession = vi.spyOn(manager, "startSession").mockImplementation(async (input) => {
      const session = {
        provider: "codex" as const,
        status: "ready" as const,
        runtimeMode: input.runtimeMode,
        threadId: input.threadId,
        resumeCursor: { threadId: `provider-${++providerThreadCounter}` },
        createdAt: "2026-10-07T10:00:00.000Z",
        updatedAt: "2026-10-07T10:00:00.000Z",
      };
      sessions.set(input.threadId, {
        session,
        account: { type: "unknown", planType: null, sparkEnabled: false },
        child: { killed: true },
        output: { close: vi.fn() },
        writer: { close: vi.fn() },
        pending: new Map(),
        pendingApprovals: new Map(),
        pendingUserInputs: new Map(),
        nativeRequestCorrelations: new Map(),
        stopping: false,
      });
      return session;
    });
    // Only the JSON-RPC transport is stubbed: `sendTurn`, notification routing
    // (including the auxiliary-thread filter) and turn lifecycle state are real.
    const notify = (context: unknown, method: string, params: Record<string, unknown>) =>
      (
        manager as unknown as {
          handleServerNotification: (context: unknown, notification: unknown) => void;
        }
      ).handleServerNotification(context, { method, params });
    let turnCounter = 0;
    const sendRequest = vi
      .spyOn(
        manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
        "sendRequest",
      )
      .mockImplementation(async (...args: unknown[]) => {
        const [context, method, params] = args as [unknown, string, Record<string, unknown>];
        if (method !== "turn/start")
          return { thread: { id: `provider-${++providerThreadCounter}` } };
        const providerThreadId = params.threadId as string;
        const prompt = (params.input as Array<{ text?: string }>)[0]?.text ?? "";
        const turnId = `turn-${++turnCounter}`;
        const failed = options?.failPrompt?.(prompt) ?? false;
        // Codex answers turn/start before it streams the turn's notifications.
        setImmediate(() => {
          notify(context, "turn/started", { threadId: providerThreadId, turn: { id: turnId } });
          for (const extra of options?.beforeAnswer?.(prompt) ?? []) {
            notify(context, extra.method, extra.params);
          }
          notify(context, "item/agentMessage/delta", {
            threadId: providerThreadId,
            turnId,
            itemId: `item-${turnId}`,
            delta: `answer to ${prompt}`,
          });
          notify(context, "turn/completed", {
            threadId: providerThreadId,
            turn: { id: turnId, status: failed ? "failed" : "completed" },
          });
          for (const extra of options?.afterCompleted?.(prompt, providerThreadId) ?? []) {
            notify(context, extra.method, extra.params);
          }
        });
        return { turn: { id: turnId } };
      });
    const stopSession = vi.spyOn(manager, "stopSession");
    return { manager, sessions, startSession, sendRequest, stopSession };
  }

  type Notification = { readonly method: string; readonly params: Record<string, unknown> };

  it("spawns one plugin-free app-server and opens a fresh thread for each later prompt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { manager, sessions, startSession, sendRequest, stopSession } =
        createOneOffPoolHarness();

      await expect(
        manager.runOneOffPrompt({ prompt: "one", cwd: "/tmp/a", timeoutMs: 1_000 }),
      ).resolves.toBe("answer to one");
      await expect(
        manager.runOneOffPrompt({ prompt: "two", cwd: "/tmp/b", timeoutMs: 1_000 }),
      ).resolves.toBe("answer to two");
      await expect(
        manager.runOneOffPrompt({ prompt: "three", cwd: "/tmp/c", timeoutMs: 1_000 }),
      ).resolves.toBe("answer to three");

      expect(startSession).toHaveBeenCalledTimes(1);
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({ disablePlugins: true, processCwd: os.tmpdir(), cwd: "/tmp/a" }),
      );
      const threadStarts = sendRequest.mock.calls.filter((call) => call[1] === "thread/start");
      expect(threadStarts).toHaveLength(2);
      expect(threadStarts[1]?.[2]).toEqual(expect.objectContaining({ cwd: "/tmp/c" }));
      expect(stopSession).not.toHaveBeenCalled();
      expect(manager.listSessions()).toEqual([]);

      const [threadId] = [...sessions.keys()];
      expect(manager.hasSession(threadId as never)).toBe(true);
      vi.advanceTimersByTime(CODEX_ONE_OFF_WORKER_IDLE_MS);
      expect(stopSession).toHaveBeenCalledWith(threadId);
      expect(sessions.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps separate warm app-servers per Codex home", async () => {
    const { manager, startSession } = createOneOffPoolHarness();
    const run = (homePath: string) =>
      manager.runOneOffPrompt({
        prompt: homePath,
        providerOptions: { codex: { homePath } },
        timeoutMs: 1_000,
      });

    await run("/homes/work");
    await run("/homes/personal");
    await run("/homes/work");

    expect(startSession).toHaveBeenCalledTimes(2);
    expect(codexOneOffPoolKey({ codex: { homePath: "/homes/work" } })).not.toBe(
      codexOneOffPoolKey({ codex: { homePath: "/homes/personal" } }),
    );
    expect(codexOneOffPoolKey({ codex: { modelProvider: "team" } })).not.toBe(
      codexOneOffPoolKey({ codex: { modelProvider: "personal" } }),
    );
    manager.stopAll();
  });

  it("serves concurrent prompts on separate processes and keeps only one warm", async () => {
    const { manager, sessions, startSession } = createOneOffPoolHarness();

    await Promise.all([
      manager.runOneOffPrompt({ prompt: "a", timeoutMs: 1_000 }),
      manager.runOneOffPrompt({ prompt: "b", timeoutMs: 1_000 }),
    ]);

    expect(startSession).toHaveBeenCalledTimes(2);
    expect(sessions.size).toBe(1);
    await manager.runOneOffPrompt({ prompt: "c", timeoutMs: 1_000 });
    expect(startSession).toHaveBeenCalledTimes(2);
    manager.stopAll();
    expect(sessions.size).toBe(0);
  });

  it("never reuses an app-server whose prompt failed", async () => {
    const { manager, sessions, startSession } = createOneOffPoolHarness({
      failPrompt: (prompt) => prompt === "bad",
    });

    await expect(manager.runOneOffPrompt({ prompt: "bad", timeoutMs: 1_000 })).rejects.toThrow(
      "Codex one-off prompt failed.",
    );
    expect(sessions.size).toBe(0);
    await manager.runOneOffPrompt({ prompt: "good", timeoutMs: 1_000 });
    expect(startSession).toHaveBeenCalledTimes(2);
    manager.stopAll();
  });

  it("ignores stragglers from the previous prompt while the next thread opens", async () => {
    const { manager, sendRequest } = createOneOffPoolHarness();
    await manager.runOneOffPrompt({ prompt: "first", timeoutMs: 1_000 });
    const transport = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === "thread/start") {
        const context = args[0] as { session: { threadId: ThreadId } };
        manager.emit("event", {
          id: asEventId(`evt-${randomUUID()}`),
          kind: "notification",
          provider: "codex",
          threadId: context.session.threadId,
          createdAt: "2026-10-07T10:00:00.500Z",
          method: "item/agentMessage/delta",
          textDelta: "stale ",
          payload: {},
        });
      }
      return transport(...args);
    });

    await expect(manager.runOneOffPrompt({ prompt: "second", timeoutMs: 1_000 })).resolves.toBe(
      "answer to second",
    );
    manager.stopAll();
  });

  it("drops notifications that still arrive for the previous prompt's provider thread", async () => {
    const { manager, startSession } = createOneOffPoolHarness({
      // provider-1 is the first prompt's thread; the second prompt runs on a new one.
      beforeAnswer: (prompt) =>
        prompt === "second"
          ? [
              {
                method: "item/agentMessage/delta",
                params: { threadId: "provider-1", turnId: "turn-1", delta: "stale " },
              },
            ]
          : [],
    });

    await manager.runOneOffPrompt({ prompt: "first", timeoutMs: 1_000 });
    await expect(manager.runOneOffPrompt({ prompt: "second", timeoutMs: 1_000 })).resolves.toBe(
      "answer to second",
    );
    expect(startSession).toHaveBeenCalledTimes(1);
    manager.stopAll();
  });

  it("retires an app-server that started another turn before it was released", async () => {
    const { manager, sessions, startSession, stopSession } = createOneOffPoolHarness({
      afterCompleted: (prompt, providerThreadId) =>
        prompt === "first"
          ? [{ method: "turn/started", params: { threadId: providerThreadId, turn: { id: "x" } } }]
          : [],
    });

    await manager.runOneOffPrompt({ prompt: "first", timeoutMs: 1_000 });
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(sessions.size).toBe(0);
    await manager.runOneOffPrompt({ prompt: "second", timeoutMs: 1_000 });
    expect(startSession).toHaveBeenCalledTimes(2);
    manager.stopAll();
  });

  it("runs a prompt without a cwd in the server cwd on both cold and warm workers", async () => {
    const { manager, startSession, sendRequest } = createOneOffPoolHarness();

    await manager.runOneOffPrompt({ prompt: "cold", timeoutMs: 1_000 });
    await manager.runOneOffPrompt({ prompt: "warm", timeoutMs: 1_000 });

    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: process.cwd(), processCwd: os.tmpdir() }),
    );
    const threadStarts = sendRequest.mock.calls.filter((call) => call[1] === "thread/start");
    expect(threadStarts).toHaveLength(1);
    expect(threadStarts[0]?.[2]).toEqual(expect.objectContaining({ cwd: process.cwd() }));
    manager.stopAll();
  });

  it("opens read-only one-off threads on cold and warm workers", async () => {
    const { manager, startSession, sendRequest } = createOneOffPoolHarness();
    try {
      await manager.runOneOffPrompt({ prompt: "cold", runtimeMode: "approval-required" });
      await manager.runOneOffPrompt({ prompt: "warm", runtimeMode: "approval-required" });
      expect(startSession).toHaveBeenCalledTimes(1);
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeMode: "approval-required" }),
      );
      expect(sendRequest.mock.calls.find((call) => call[1] === "thread/start")?.[2]).toMatchObject({
        sandbox: "read-only",
        approvalPolicy: "untrusted",
      });
    } finally {
      manager.stopAll();
    }
  });

  it("replaces a warm app-server that exited while idle", async () => {
    const { manager, sessions, startSession } = createOneOffPoolHarness();

    await manager.runOneOffPrompt({ prompt: "first", timeoutMs: 1_000 });
    const [threadId] = [...sessions.keys()];
    sessions.delete(threadId!);
    await manager.runOneOffPrompt({ prompt: "second", timeoutMs: 1_000 });

    expect(startSession).toHaveBeenCalledTimes(2);
    expect([...sessions.keys()]).not.toContain(threadId);
    manager.stopAll();
  });
});

describe("thread checkpoint control", () => {
  it("reads all turn pages in order with full items and the provider thread id", async () => {
    const { manager, context, requireSession, sendRequest } = createThreadControlHarness();
    context.session.resumeCursor = { threadId: "provider-thread" };
    const turns = Array.from({ length: 51 }, (_, index) => ({
      id: `turn_${index}`,
      itemsView: "full",
      items: [
        { type: "userMessage", content: [{ type: "text", text: `hello ${index}` }] },
        { type: "agentMessage", id: `message_${index}`, text: "complete response" },
        { type: "commandExecution", id: `command_${index}`, aggregatedOutput: "complete output" },
      ],
    }));
    sendRequest
      .mockResolvedValueOnce({ data: turns.slice(0, 50), nextCursor: "next" })
      .mockResolvedValueOnce({ data: turns.slice(50), nextCursor: null });
    const result = await manager.readThread(asThreadId("thread_1"));
    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest.mock.calls).toEqual([
      [
        context,
        "thread/turns/list",
        { threadId: "provider-thread", limit: 50, sortDirection: "asc", itemsView: "full" },
      ],
      [
        context,
        "thread/turns/list",
        {
          threadId: "provider-thread",
          limit: 50,
          sortDirection: "asc",
          itemsView: "full",
          cursor: "next",
        },
      ],
    ]);
    expect(result).toEqual({
      historyCoverage: "complete",
      threadId: "provider-thread",
      turns: turns.map(({ id, items }) => ({ id, items })),
    });
  });

  it.each([{ data: [] }, { data: [{ id: "turn_1", items: [], itemsView: "full" }] }])(
    "reads a terminal page without additional requests: %j",
    async ({ data }) => {
      const { manager, sendRequest } = createThreadControlHarness();
      sendRequest.mockResolvedValue({ data, nextCursor: null });
      const result = await manager.readThread(asThreadId("thread_1"));
      expect(result.turns).toEqual(data.map(({ id, items }) => ({ id, items })));
      expect(sendRequest).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    null,
    { data: [], nextCursor: 1 },
    { data: [] },
    { data: [], nextCursor: "" },
    { data: [{}], nextCursor: null },
    { data: [{ id: " ", items: [], itemsView: "full" }], nextCursor: null },
    { data: [{ id: "turn_1", items: [], itemsView: "summary" }], nextCursor: null },
    { data: [{ id: "turn_1", itemsView: "full" }], nextCursor: null },
  ])("rejects malformed or incomplete pages without fallback: %j", async (page) => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue(page);
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toThrow(
      "thread/turns/list returned",
    );
    expect(sendRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects repeated cursors", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({ data: [], nextCursor: "same" });
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toThrow("repeated cursor");
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });

  it("rejects duplicate turn ids across pages", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    const data = [{ id: "turn_1", items: [], itemsView: "full" }];
    sendRequest
      .mockResolvedValueOnce({ data, nextCursor: "next" })
      .mockResolvedValueOnce({ data, nextCursor: null });
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toThrow(
      "invalid or incomplete turn",
    );
  });

  it.each([
    new Error("Timed out waiting for thread/turns/list."),
    new CodexJsonRpcError("thread/turns/list", -32602, "invalid params"),
    new CodexJsonRpcError("thread/turns/list", -32603, "internal error"),
    new Error("method not supported"),
  ])("does not fall back on other errors: %s", async (error) => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockRejectedValue(error);
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toBe(error);
    expect(sendRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects a failed later page without returning partial history or caching unsupported", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest
      .mockResolvedValueOnce({
        data: [{ id: "turn_1", items: [], itemsView: "full" }],
        nextCursor: "next",
      })
      .mockRejectedValueOnce(new CodexJsonRpcError("thread/turns/list", -32601, "method not found"))
      .mockResolvedValueOnce({ data: [], nextCursor: null });
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toThrow("while paging");
    await expect(manager.readThread(asThreadId("thread_1"))).resolves.toEqual({
      historyCoverage: "complete",
      threadId: "thread_1",
      turns: [],
    });
    expect(sendRequest.mock.calls.every((call) => call[1] === "thread/turns/list")).toBe(true);
  });

  it.each([
    { thread: { id: "thread_1", turns: [{ id: "turn_1", items: [] }] } },
    { threadId: "thread_1", turns: [{ id: "turn_1", items: [] }] },
  ])("caches unsupported pagination only for the current session: %j", async (legacy) => {
    const { manager, context, requireSession, sendRequest } = createThreadControlHarness();
    sendRequest
      .mockRejectedValueOnce(new CodexJsonRpcError("thread/turns/list", -32601, "method not found"))
      .mockResolvedValue(legacy);
    const expected = { threadId: "thread_1", turns: [{ id: "turn_1", items: [] }] };
    await expect(manager.readThread(asThreadId("thread_1"))).resolves.toEqual(expected);
    await expect(manager.readThread(asThreadId("thread_1"))).resolves.toEqual(expected);
    expect(sendRequest.mock.calls.map((call) => call[1])).toEqual([
      "thread/turns/list",
      "thread/read",
      "thread/read",
    ]);
    expect(sendRequest).toHaveBeenLastCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    requireSession.mockReturnValue({ session: context.session });
    sendRequest.mockResolvedValueOnce({ data: [], nextCursor: null });
    await manager.readThread(asThreadId("thread_1"));
    expect(sendRequest.mock.calls.at(-1)?.[1]).toBe("thread/turns/list");
  });

  const page = (...ids: string[]) => ({
    data: ids.map((id) => ({ id, items: [], itemsView: "full" })),
    nextCursor: null,
  });
  // Shape returned by Codex 0.159.2: metadata only, history comes from thread/turns/list.
  const revertResponse = (threadId = "thread_1") => ({
    thread: { id: threadId, turns: [] },
    turnsBackwardsCursor: null,
    itemsBackwardsCursor: null,
  });

  it("reverts via thread/revert before the named turn and returns the paged read-back", async () => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    sendRequest.mockResolvedValueOnce(revertResponse()).mockResolvedValueOnce(page("turn_1"));

    const result = await manager.rollbackThread(asThreadId("thread_1"), 2, "turn_2");

    expect(sendRequest.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["thread/revert", { threadId: "thread_1", beforeTurnId: "turn_2" }],
      [
        "thread/turns/list",
        { threadId: "thread_1", limit: 50, sortDirection: "asc", itemsView: "full" },
      ],
    ]);
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
    });
    expect(result).toEqual({
      historyCoverage: "complete",
      threadId: "thread_1",
      turns: [{ id: "turn_1", items: [] }],
    });
  });

  it("derives the revert boundary from the read-back when no turn id is given", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest
      .mockResolvedValueOnce(page("turn_1", "turn_2", "turn_3"))
      .mockResolvedValueOnce(revertResponse())
      .mockResolvedValueOnce(page("turn_1"));

    await manager.rollbackThread(asThreadId("thread_1"), 2);

    expect(sendRequest.mock.calls[1]?.[1]).toBe("thread/revert");
    expect(sendRequest.mock.calls[1]?.[2]).toEqual({
      threadId: "thread_1",
      beforeTurnId: "turn_2",
    });
  });

  it("adopts a reloaded provider thread id returned by thread/revert", async () => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    sendRequest
      .mockResolvedValueOnce(revertResponse("thread_reloaded"))
      .mockResolvedValueOnce(page("turn_1"))
      .mockResolvedValueOnce(page());

    await manager.rollbackThread(asThreadId("thread_1"), 1, "turn_1");

    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      resumeCursor: { threadId: "thread_reloaded", rewindSourceThreadId: "thread_1" },
    });
  });

  it.each([
    new CodexJsonRpcError("thread/revert", -32601, "method not found"),
    new CodexJsonRpcError(
      "thread/revert",
      -32600,
      "Invalid request: unknown variant `thread/revert`, expected one of `initialize`, `thread/rollback`",
    ),
  ])("falls back to thread/rollback on older CLIs and caches it: %s", async (unknownMethod) => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const legacy = { thread: { id: "thread_1", turns: [{ id: "turn_1", items: [] }] } };
    sendRequest
      .mockRejectedValueOnce(unknownMethod)
      .mockResolvedValueOnce(page("turn_1", "turn_2", "turn_3"))
      .mockResolvedValueOnce(legacy)
      .mockResolvedValueOnce(page("turn_1", "turn_2"))
      .mockResolvedValueOnce(legacy);

    const result = await manager.rollbackThread(asThreadId("thread_1"), 2, "turn_2");
    await manager.rollbackThread(asThreadId("thread_1"), 1, "turn_2");

    // Each count-based rollback is preceded by a boundary check; revert is not retried.
    expect(sendRequest.mock.calls.map((call) => call[1])).toEqual([
      "thread/revert",
      "thread/turns/list",
      "thread/rollback",
      "thread/turns/list",
      "thread/rollback",
    ]);
    expect(sendRequest).toHaveBeenNthCalledWith(3, context, "thread/rollback", {
      threadId: "thread_1",
      numTurns: 2,
    });
    expect(result).toEqual({ threadId: "thread_1", turns: [{ id: "turn_1", items: [] }] });
  });

  it("refuses a count-based rollback when the boundary turn is no longer at the end", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    (context as { revertUnsupported?: boolean }).revertUnsupported = true;
    // An earlier rollback already dropped turn_2 and turn_3.
    sendRequest.mockResolvedValueOnce(page("turn_1"));

    await expect(manager.rollbackThread(asThreadId("thread_1"), 2, "turn_2")).rejects.toThrow(
      "refusing a count-based rollback",
    );
    expect(sendRequest.mock.calls.map((call) => call[1])).toEqual(["thread/turns/list"]);
  });

  it("refuses further count-based rollbacks after one got no response", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    (context as { revertUnsupported?: boolean }).revertUnsupported = true;
    sendRequest
      .mockResolvedValueOnce(page("turn_1", "turn_2"))
      .mockRejectedValueOnce(new Error("Timed out waiting for thread/rollback."));

    await expect(manager.rollbackThread(asThreadId("thread_1"), 1, "turn_2")).rejects.toThrow(
      "Timed out",
    );
    await expect(manager.rollbackThread(asThreadId("thread_1"), 1, "turn_2")).rejects.toThrow(
      "may still apply",
    );
    expect(sendRequest.mock.calls.map((call) => call[1])).toEqual([
      "thread/turns/list",
      "thread/rollback",
    ]);
  });

  it("keeps count-based rollback available after a definite rejection", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    (context as { revertUnsupported?: boolean }).revertUnsupported = true;
    sendRequest
      .mockResolvedValueOnce(page("turn_1", "turn_2"))
      .mockRejectedValueOnce(new CodexJsonRpcError("thread/rollback", -32600, "thread busy"))
      .mockResolvedValueOnce(page("turn_1", "turn_2"))
      .mockResolvedValueOnce({ thread: { id: "thread_1", turns: [{ id: "turn_1", items: [] }] } });

    await expect(manager.rollbackThread(asThreadId("thread_1"), 1, "turn_2")).rejects.toThrow(
      "thread busy",
    );
    await expect(manager.rollbackThread(asThreadId("thread_1"), 1, "turn_2")).resolves.toEqual({
      threadId: "thread_1",
      turns: [{ id: "turn_1", items: [] }],
    });
  });

  it("does not fall back when thread/revert rejects the thread itself", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockRejectedValueOnce(
      new CodexJsonRpcError(
        "thread/revert",
        -32600,
        "Invalid request: ephemeral threads do not support thread/revert",
      ),
    );

    await expect(manager.rollbackThread(asThreadId("thread_1"), 1, "turn_1")).rejects.toThrow(
      "ephemeral threads do not support thread/revert",
    );
    expect(sendRequest.mock.calls.map((call) => call[1])).toEqual(["thread/revert"]);
  });
});

describe("isUnknownMethodError", () => {
  it("only matches an unknown-method rejection of the named method", () => {
    const unknownVariant = new CodexJsonRpcError(
      "thread/rollback",
      -32600,
      "Invalid request: unknown variant `thread/rollback`, expected one of `thread/revert`",
    );
    expect(isUnknownMethodError(unknownVariant, "thread/rollback")).toBe(true);
    expect(isUnknownMethodError(unknownVariant, "thread/revert")).toBe(false);
    expect(
      isUnknownMethodError(
        new CodexJsonRpcError("thread/revert", -32600, "Invalid request: missing field"),
        "thread/revert",
      ),
    ).toBe(false);
    expect(isUnknownMethodError(new Error("thread/revert failed"), "thread/revert")).toBe(false);
  });
});

describe("respondToRequest", () => {
  it.each([
    ["accept", "approved"],
    ["acceptForSession", "approved_for_session"],
    ["decline", "denied"],
    ["cancel", "abort"],
  ] as const)("translates legacy approval decision %s", (decision, expected) => {
    expect(legacyCodexApprovalDecision(decision)).toBe(expected);
  });

  it.each([
    [
      "accept",
      "accept",
      {
        permissions: {
          filesystem: { read: true, write: true },
        },
      },
    ],
    [
      "acceptForSession",
      "acceptForSession",
      {
        scope: "session",
        permissions: {
          filesystem: { read: true, write: true },
        },
      },
    ],
    ["decline", "decline", { permissions: {} }],
    ["cancel", "cancel", { permissions: {} }],
  ] as const)(
    "serializes Codex permission approval decision %s",
    async (_label, decision, result) => {
      const { manager, context, requestId, requireSession, writeMessage, emitEvent } =
        createPendingApprovalHarness();

      await manager.respondToRequest(asThreadId("thread_1"), requestId, decision);

      expect(requireSession).toHaveBeenCalledWith("thread_1");
      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 43,
        result,
      });
      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "item/requestApproval/decision",
          requestKind: "permission",
          payload: {
            requestId: "req-permissions-1",
            requestKind: "permission",
            requestMethod: "item/permissions/requestApproval",
            requestedPermissions: { filesystem: { read: true, write: true } },
            decision,
          },
        }),
      );
    },
  );

  it("serializes malformed Codex permission approvals as empty grants", async () => {
    const { manager, context, requestId, requireSession, writeMessage, emitEvent } =
      createPendingApprovalHarness(null);

    await manager.respondToRequest(asThreadId("thread_1"), requestId, "accept");

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 43,
      result: {
        permissions: {},
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/requestApproval/decision",
        requestKind: "permission",
        payload: {
          requestId: "req-permissions-1",
          requestKind: "permission",
          requestMethod: "item/permissions/requestApproval",
          decision: "accept",
        },
      }),
    );
  });

  it("retains approval state when the JSON-RPC response write fails", async () => {
    const { manager, context, requestId, writeMessage, emitEvent } = createPendingApprovalHarness();
    writeMessage.mockRejectedValueOnce(new Error("stdin disconnected"));

    await expect(
      manager.respondToRequest(asThreadId("thread_1"), requestId, "accept"),
    ).rejects.toThrow("stdin disconnected");

    expect(context.pendingApprovals.has(requestId)).toBe(true);
    expect(
      (
        context as typeof context & {
          nativeRequestCorrelations: Map<string, { resolvedLocally: boolean }>;
        }
      ).nativeRequestCorrelations.get("43")?.resolvedLocally,
    ).toBe(false);
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it("lets a provider resolution win a race with an in-flight approval write", async () => {
    const { manager, context, requestId, writeMessage, emitEvent } = createPendingApprovalHarness();
    let finishWrite: (() => void) | undefined;
    writeMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    );

    const response = manager.respondToRequest(asThreadId("thread_1"), requestId, "accept");
    await vi.waitFor(() => expect(writeMessage).toHaveBeenCalledOnce());
    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { requestId: 43 },
    });
    finishWrite?.();
    await response;

    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({ method: "serverRequest/resolved" }),
    );
    expect(context.pendingApprovals.has(requestId)).toBe(false);
  });

  it.each([
    ["accept", "approved"],
    ["acceptForSession", "approved_for_session"],
    ["decline", "denied"],
    ["cancel", "abort"],
  ] as const)("serializes legacy exec approval %s", async (decision, translated) => {
    const manager = new CodexAppServerManager();
    const requestId = ApprovalRequestId.makeUnsafe("req-legacy-exec");
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        runtimeMode: "full-access",
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map([
        [
          requestId,
          {
            requestId,
            jsonRpcId: 81,
            method: "execCommandApproval",
            requestKind: "command",
            responseKind: "legacy-decision",
            threadId: asThreadId("thread_1"),
          },
        ],
      ]),
      nativeRequestCorrelations: new Map(),
    };
    vi.spyOn(
      manager as unknown as { requireSession: (threadId: ThreadId) => unknown },
      "requireSession",
    ).mockReturnValue(context);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    vi.spyOn(
      manager as unknown as { emitEvent: (...args: unknown[]) => void },
      "emitEvent",
    ).mockImplementation(() => {});

    await manager.respondToRequest(asThreadId("thread_1"), requestId, decision);

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 81,
      result: { decision: translated },
    });
  });
});

describe("Codex server requests", () => {
  function requestContext(manager: CodexAppServerManager) {
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        runtimeMode: "full-access",
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      elicitations: new ElicitationRegistry(),
      nativeRequestCorrelations: new Map(),
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
      context.session.threadId,
      context,
    );
    return context;
  }

  it("routes legacy callId fields to provider items", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest(context, {
      id: 82,
      method: "execCommandApproval",
      params: {
        conversationId: "thread_1",
        callId: "exec-legacy-1",
        command: ["git", "status"],
      },
    });

    const pending = Array.from(context.pendingApprovals.values())[0] as
      | Record<string, unknown>
      | undefined;
    expect(pending).toMatchObject({
      method: "execCommandApproval",
      requestKind: "command",
      responseKind: "legacy-decision",
      itemId: "exec-legacy-1",
    });
    expect(context.nativeRequestCorrelations.size).toBe(1);
  });

  it("bounds native request correlations while retaining the newest prompts", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const handleServerRequest = (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest.bind(manager);

    for (let requestId = 1; requestId <= 300; requestId += 1) {
      handleServerRequest(context, {
        id: requestId,
        method: "execCommandApproval",
        params: {
          conversationId: "thread_1",
          callId: `exec-${requestId}`,
          command: ["echo", String(requestId)],
        },
      });
    }

    expect(context.nativeRequestCorrelations.size).toBe(256);
    expect(context.nativeRequestCorrelations.has("44")).toBe(false);
    expect(context.nativeRequestCorrelations.has("45")).toBe(true);
    expect(context.nativeRequestCorrelations.has("300")).toBe(true);

    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 1 },
    });

    expect(context.pendingApprovals.size).toBe(299);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: "serverRequest/resolved",
      requestKind: "command",
      itemId: "exec-1",
      payload: {
        request: { method: "execCommandApproval", kind: "command" },
        resolutionSource: "server",
      },
    });
  });

  it("stops asking for commands the user allowed for the session, until the mode changes", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      requireSession: (threadId: string) => unknown;
      writeMessage: (...args: unknown[]) => Promise<void>;
    };
    vi.spyOn(internals, "requireSession").mockReturnValue(context);
    const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
    const command = (id: number, method = "item/commandExecution/requestApproval") =>
      internals.handleServerRequest(context, {
        id,
        method,
        params: { threadId: "thread_1", turnId: "turn_1", itemId: `item-${id}`, command: "ls" },
      });

    command(90);
    const [first] = context.pendingApprovals.keys();
    await manager.respondToRequest(asThreadId("thread_1"), first!, "acceptForSession");
    expect(context.pendingApprovals.size).toBe(0);

    // A new command in the same mode is answered without a prompt.
    command(91);
    await vi.waitFor(() =>
      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 91,
        result: { decision: "acceptForSession" },
      }),
    );
    expect(context.pendingApprovals.size).toBe(0);

    // File changes were never allowed, so they still ask.
    command(92, "item/fileChange/requestApproval");
    expect(context.pendingApprovals.size).toBe(1);
    context.pendingApprovals.clear();

    // Another runtime mode ends the allowance.
    (context.session as { runtimeMode: string }).runtimeMode = "approval-required";
    command(93);
    expect(context.pendingApprovals.size).toBe(1);
  });

  it("answers a policy-enforced read-only stage's requests with F5's classifier", async () => {
    const manager = new CodexAppServerManager();
    const context = Object.assign(requestContext(manager), {
      workflowExecutionProfile: "unattended-readonly",
      readOnlyMode: "ask-every-command",
    });
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      writeMessage: (...args: unknown[]) => Promise<void>;
    };
    const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    const ask = (id: number, method: string, params: Record<string, unknown>) =>
      internals.handleServerRequest(context, {
        id,
        method,
        params: { threadId: "thread_1", turnId: "turn_1", itemId: `item-${id}`, ...params },
      });

    ask(1, "item/commandExecution/requestApproval", {
      command: "/bin/zsh -lc 'git diff HEAD~1 --stat'",
    });
    ask(2, "item/commandExecution/requestApproval", { command: "/bin/zsh -lc 'touch marker'" });
    ask(3, "execCommandApproval", { callId: "legacy", command: ["bash", "-lc", "rm -f x"] });
    ask(4, "item/fileChange/requestApproval", {});

    await vi.waitFor(() => expect(writeMessage).toHaveBeenCalledTimes(4));
    expect(writeMessage.mock.calls.map(([, response]) => response)).toEqual([
      { id: 1, result: { decision: "accept" } },
      { id: 2, result: { decision: "decline" } },
      { id: 3, result: { decision: "denied" } },
      { id: 4, result: { decision: "decline" } },
    ]);
    // Nothing waits on the user, and only refusals are reported.
    expect(context.pendingApprovals.size).toBe(0);
    expect(events.map((event) => [event.method, event.requestKind])).toEqual([
      ["f5/readOnly/refused", "command"],
      ["f5/readOnly/refused", "command"],
      ["f5/readOnly/refused", "file-change"],
    ]);
    expect(events[0]).toMatchObject({
      turnId: "turn_1",
      itemId: "item-2",
      payload: {
        requestMethod: "item/commandExecution/requestApproval",
        reason: "`touch` is not on the read-only allowlist",
      },
    });
  });

  it("never answers a read-only stage with a rule that would outlive the request", async () => {
    const manager = new CodexAppServerManager();
    const context = Object.assign(requestContext(manager), {
      workflowExecutionProfile: "unattended-readonly",
      readOnlyMode: "ask-on-escalation",
    });
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      writeMessage: (...args: unknown[]) => Promise<void>;
    };
    const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
    // The shape Codex 0.170 sends after its sandbox failed to start (gate G3).
    internals.handleServerRequest(context, {
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: {
        kind: "command",
        threadId: "thread_1",
        turnId: "turn_1",
        itemId: "item-7",
        reason: "Allow running ls outside the sandbox after the sandbox failed to start?",
        command: "/bin/zsh -lc ls",
        proposedExecpolicyAmendment: ["ls"],
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["ls"] } },
          "cancel",
        ],
      },
    });
    await vi.waitFor(() => expect(writeMessage).toHaveBeenCalledTimes(1));
    // An execpolicy amendment or a session allowance would be written as a rule.
    expect(writeMessage.mock.calls[0]?.[1]).toEqual({ id: 7, result: { decision: "accept" } });
  });

  it("answers an escalation request after a sandbox failure, declining it plainly", async () => {
    const manager = new CodexAppServerManager();
    const context = Object.assign(requestContext(manager), {
      workflowExecutionProfile: "unattended-readonly",
      readOnlyMode: "ask-on-escalation",
    });
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      writeMessage: (...args: unknown[]) => Promise<void>;
    };
    const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    // The shape Codex 0.170 sends to rerun a command outside its sandbox (gates G3, G3b): it
    // offers no `decline`, and `cancel` would end the turn.
    const ask = (id: number, command: string) =>
      internals.handleServerRequest(context, {
        id,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId: "thread_1",
          turnId: "turn_1",
          itemId: `item-${id}`,
          reason: "Allow running it outside the sandbox after the sandbox failed to start?",
          command,
          proposedExecpolicyAmendment: command.split(" ").slice(2),
          availableDecisions: [
            "accept",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["x"] } },
            "cancel",
          ],
        },
      });
    ask(1, "/bin/zsh -lc 'stat notes.txt'");
    ask(2, "/bin/zsh -lc 'touch marker'");
    await vi.waitFor(() => expect(writeMessage).toHaveBeenCalledTimes(2));
    expect(writeMessage.mock.calls.map(([, response]) => response)).toEqual([
      { id: 1, result: { decision: "accept" } },
      { id: 2, result: { decision: "decline" } },
    ]);
    expect(context.pendingApprovals.size).toBe(0);
    expect(events.map((event) => [event.method, event.itemId])).toEqual([
      ["f5/readOnly/refused", "item-2"],
    ]);
  });

  it("leaves a sandboxed read-only stage's requests to the normal flow", () => {
    const manager = new CodexAppServerManager();
    const context = Object.assign(requestContext(manager), {
      workflowExecutionProfile: "unattended-readonly",
      readOnlyMode: "sandbox",
    });
    (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest(context, {
      id: 5,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread_1", turnId: "turn_1", itemId: "item-5", command: "git status" },
    });
    expect(context.pendingApprovals.size).toBe(1);
  });

  it("never lets a session allowance satisfy a human checkpoint", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      requireSession: (threadId: string) => unknown;
      writeMessage: (...args: unknown[]) => Promise<void>;
    };
    vi.spyOn(internals, "requireSession").mockReturnValue(context);
    const writeMessage = vi.spyOn(internals, "writeMessage").mockResolvedValue();
    const ask = (id: number, kind: string) =>
      internals.handleServerRequest(context, {
        id,
        method: "item/commandExecution/requestApproval",
        params: {
          kind,
          threadId: "thread_1",
          turnId: "turn_1",
          itemId: "item-" + id,
          command: "ls",
        },
      });
    ask(190, "command");
    await manager.respondToRequest(
      asThreadId("thread_1"),
      [...context.pendingApprovals.keys()][0]!,
      "acceptForSession",
    );
    writeMessage.mockClear();
    ask(191, "humanCommand");
    expect(writeMessage).not.toHaveBeenCalled();
    const requestId = [...context.pendingApprovals.keys()][0]!;
    await expect(
      manager.respondToRequest(asThreadId("thread_1"), requestId, "acceptForSession"),
    ).rejects.toThrow();
    await manager.respondToRequest(asThreadId("thread_1"), requestId, "accept");
    expect(writeMessage).toHaveBeenCalledWith(context, { id: 191, result: { decision: "accept" } });
  });

  it("answers a session-allowed request only with a decision the request offers", () => {
    expect(codexSessionAllowedResponse("legacy-decision", undefined)).toEqual({
      decision: "approved_for_session",
    });
    expect(
      codexSessionAllowedResponse("decision", { decisions: new Set(["accept", "decline"]) }),
    ).toEqual({ decision: "accept" });
    expect(codexSessionAllowedResponse("decision", { decisions: new Set(["decline"]) })).toBeNull();
    expect(codexSessionAllowedResponse("permissions", undefined)).toBeNull();
  });

  it("answers currentTime/read without creating a prompt", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_999);
    try {
      (
        manager as unknown as {
          handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
        }
      ).handleServerRequest(context, { id: 83, method: "currentTime/read", params: {} });

      await vi.waitFor(() => {
        expect(writeMessage).toHaveBeenCalledWith(context, {
          id: 83,
          result: { currentTimeAt: 1_750_000_000 },
        });
      });
    } finally {
      dateNow.mockRestore();
    }
    expect(context.pendingApprovals.size).toBe(0);
    expect(context.pendingUserInputs.size).toBe(0);
  });

  it("keeps MCP app approval pending until the user chooses an advertised response", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    vi.spyOn(
      manager as unknown as { requireSession: (...args: unknown[]) => unknown },
      "requireSession",
    ).mockReturnValue(context);
    const events: Array<{ requestId?: ApprovalRequestId | undefined }> = [];
    manager.on("event", (event) => events.push(event));
    (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest(context, {
      id: 84,
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        serverName: "example",
        message: "Allow ChatGPT to use Calendar?",
        requestedSchema: {
          type: "object",
          properties: { scope: { type: "string", enum: ["once", "session", "always"] } },
          required: ["scope"],
        },
      },
    });
    expect(writeMessage).not.toHaveBeenCalled();
    const requestId = events[0]?.requestId;
    expect(requestId).toBeDefined();
    await manager.respondToRequest(asThreadId("thread_1"), requestId!, "acceptAlways");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 84,
      result: { action: "accept", content: { scope: "always" }, _meta: { persist: "always" } },
    });
    await expect(
      manager.respondToRequest(asThreadId("thread_1"), requestId!, "acceptAlways"),
    ).rejects.toThrow("Unknown pending approval");
  });

  it("sends an execpolicy amendment only when the command approval offered it", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    vi.spyOn(
      manager as unknown as { requireSession: (...args: unknown[]) => unknown },
      "requireSession",
    ).mockReturnValue(context);
    const events: Array<{ requestId?: ApprovalRequestId | undefined }> = [];
    manager.on("event", (event) => events.push(event));
    const handle = (request: Record<string, unknown>) =>
      (
        manager as unknown as {
          handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
        }
      ).handleServerRequest(context, request);

    handle({
      id: 90,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread_1",
        turnId: "turn_1",
        itemId: "item_1",
        command: "git status --short",
        proposedExecpolicyAmendment: ["git", "status"],
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } },
          "decline",
        ],
      },
    });
    const offered = events[0]?.requestId;
    expect(offered).toBeDefined();
    await expect(
      manager.respondToRequest(asThreadId("thread_1"), offered!, "acceptForSession"),
    ).rejects.toThrow("does not offer 'acceptForSession'");
    expect(writeMessage).not.toHaveBeenCalled();
    await manager.respondToRequest(asThreadId("thread_1"), offered!, "acceptAlways");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 90,
      result: {
        decision: {
          acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] },
        },
      },
    });

    handle({
      id: 91,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread_1", turnId: "turn_1", itemId: "item_2", command: "ls" },
    });
    const plain = events.at(-1)?.requestId;
    await expect(
      manager.respondToRequest(asThreadId("thread_1"), plain!, "acceptAlways"),
    ).rejects.toThrow("only supported when the provider offered it");
    await manager.respondToRequest(asThreadId("thread_1"), plain!, "acceptForSession");
    expect(writeMessage).toHaveBeenLastCalledWith(context, {
      id: 91,
      result: { decision: "acceptForSession" },
    });
  });

  it("cancels MCP forms with unsupported constraints visibly, without publishing a request", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    const events: Array<{ kind?: string; method?: string; message?: string | undefined }> = [];
    manager.on("event", (event) => events.push(event));
    (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest(context, {
      id: 85,
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        message: "Optional profile data",
        requestedSchema: {
          type: "object",
          properties: { code: { type: "string", pattern: "^[0-9]+$" } },
        },
      },
    });
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 85,
      result: { action: "cancel", content: null, _meta: null },
    });
    expect(events.some((event) => event.kind === "request")).toBe(false);
    const warning = events.find((event) => event.method === "protocol/unsupportedServerRequest");
    expect(warning?.message).toContain('unsupported constraint "pattern"');
  });

  it("answers supported MCP forms privately and settles them on native completion", async () => {
    const SENTINEL = "sentinel-value-4be1";
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();
    vi.spyOn(
      manager as unknown as { requireSession: (...args: unknown[]) => unknown },
      "requireSession",
    ).mockReturnValue(context);
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
    };
    internals.handleServerRequest(context, {
      id: 86,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread_1",
        turnId: "turn_1",
        serverName: "profile",
        mode: "form",
        message: "Optional profile data",
        requestedSchema: {
          type: "object",
          properties: {
            nickname: { type: "string", maxLength: 40 },
            remember: { type: "boolean", default: true },
          },
          required: ["nickname"],
        },
      },
    });
    expect(writeMessage).not.toHaveBeenCalled();
    const opened = events.find((event) => event.method === CODEX_ELICITATION_OPENED_METHOD);
    if (!opened) throw new Error("expected an elicitation request");
    expect(opened.kind).toBe("request");
    const requestId = opened.requestId as ApprovalRequestId;
    expect(
      (opened.payload as { elicitation: { fields: unknown[] } }).elicitation.fields,
    ).toHaveLength(2);

    await expect(
      manager.respondToElicitation(asThreadId("thread_1"), requestId, {
        action: "accept",
        content: { remember: false },
      }),
    ).rejects.toThrow('"nickname" is required');
    expect(writeMessage).not.toHaveBeenCalled();

    await manager.respondToElicitation(asThreadId("thread_1"), requestId, {
      action: "accept",
      content: { nickname: SENTINEL },
    });
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 86,
      result: { action: "accept", content: { nickname: SENTINEL }, _meta: null },
    });
    await expect(
      manager.respondToElicitation(asThreadId("thread_1"), requestId, { action: "cancel" }),
    ).rejects.toThrow("never sends an answer twice");

    internals.handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 86 },
    });
    const settled = events.find((event) => event.method === CODEX_ELICITATION_SETTLED_METHOD);
    expect(settled).toMatchObject({ requestId, payload: { receipt: "resolved" } });
    expect(JSON.stringify(events)).not.toContain(SENTINEL);
  });

  it("settles a cancelled MCP form as cancelled, not as a provided answer", async () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    vi.spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    ).mockResolvedValue();
    vi.spyOn(
      manager as unknown as { requireSession: (...args: unknown[]) => unknown },
      "requireSession",
    ).mockReturnValue(context);
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    const internals = manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
    };
    internals.handleServerRequest(context, {
      id: 87,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread_1",
        turnId: "turn_1",
        serverName: "profile",
        mode: "form",
        message: "Token?",
        requestedSchema: { type: "object", properties: { token: { type: "string" } } },
      },
    });
    const opened = events.find((event) => event.method === CODEX_ELICITATION_OPENED_METHOD);
    const requestId = opened?.requestId as ApprovalRequestId;
    // As an unattended workflow stage does.
    await manager.respondToElicitation(asThreadId("thread_1"), requestId, { action: "cancel" });
    internals.handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 87 },
    });
    const settled = events.find((event) => event.method === CODEX_ELICITATION_SETTLED_METHOD);
    expect(settled).toMatchObject({ requestId, payload: { receipt: "cancelled" } });
  });

  it.each([
    ["item/tool/call", "dynamic tool"],
    ["account/chatgptAuthTokens/refresh", "auth-token refresh"],
    ["attestation/generate", "attestation"],
  ] as const)("rejects unexpected %s requests deterministically", async (method, messagePart) => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const events: Array<{ method: string; message?: string }> = [];
    manager.on("event", (event) =>
      events.push({
        method: event.method,
        ...(event.message === undefined ? {} : { message: event.message }),
      }),
    );
    const writeMessage = vi
      .spyOn(
        manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
        "writeMessage",
      )
      .mockResolvedValue();

    (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => void;
      }
    ).handleServerRequest(context, { id: 90, method, params: {} });

    await vi.waitFor(() => {
      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 90,
        error: {
          code: -32000,
          message: expect.stringContaining(messagePart),
        },
      });
    });
    expect(events).toEqual([
      expect.objectContaining({
        method: "protocol/unsupportedServerRequest",
        message: expect.stringContaining(messagePart),
      }),
    ]);
  });

  it("clears externally resolved prompts while preserving request type", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const requestId = ApprovalRequestId.makeUnsafe("req-external");
    context.pendingApprovals.set(requestId, {});
    context.nativeRequestCorrelations.set("85", {
      nativeRequestId: "85",
      requestId,
      method: "applyPatchApproval",
      requestKind: "file-change",
      responseChannel: "approval",
      itemId: "patch-call-1",
      resolvedLocally: false,
    });
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 85 },
    });

    expect(context.pendingApprovals.size).toBe(0);
    expect(context.nativeRequestCorrelations.size).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: "serverRequest/resolved",
      requestId: "req-external",
      requestKind: "file-change",
      itemId: "patch-call-1",
      payload: {
        request: { method: "applyPatchApproval", kind: "file-change" },
        resolutionSource: "server",
      },
    });
  });

  it("preserves the permission profile when a prompt is resolved externally", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const requestId = ApprovalRequestId.makeUnsafe("req-external-permission");
    const requestedPermissions = {
      fileSystem: {
        entries: [{ access: "write", path: { type: "glob_pattern", pattern: "/w/out/**" } }],
      },
    };
    context.pendingApprovals.set(requestId, { requestedPermissions });
    context.nativeRequestCorrelations.set("85", {
      nativeRequestId: "85",
      requestId,
      method: "item/permissions/requestApproval",
      requestKind: "permission",
      responseChannel: "approval",
      resolvedLocally: false,
    });
    const events: Array<Record<string, unknown>> = [];
    manager.on("event", (event) => events.push(event as unknown as Record<string, unknown>));
    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 85 },
    });
    expect(context.pendingApprovals.size).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: "serverRequest/resolved",
      payload: {
        request: { method: "item/permissions/requestApproval", kind: "permission" },
        requestedPermissions,
      },
    });
  });

  it("suppresses the server acknowledgement after a local resolution", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const requestId = ApprovalRequestId.makeUnsafe("req-local");
    context.nativeRequestCorrelations.set("86", {
      nativeRequestId: "86",
      requestId,
      method: "execCommandApproval",
      requestKind: "command",
      responseChannel: "approval",
      resolvedLocally: true,
    });
    const events: unknown[] = [];
    manager.on("event", (event) => events.push(event));

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 86 },
    });

    expect(events).toEqual([]);
    expect(context.nativeRequestCorrelations.size).toBe(0);
  });

  it("suppresses uncorrelated late server acknowledgements", () => {
    const manager = new CodexAppServerManager();
    const context = requestContext(manager);
    const events: unknown[] = [];
    manager.on("event", (event) => events.push(event));

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "serverRequest/resolved",
      params: { threadId: "thread_1", requestId: 999 },
    });

    expect(events).toEqual([]);
  });
});

describe("respondToUserInput", () => {
  it("serializes canonical answers to Codex native answer objects", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: "All request methods",
        compat: "Keep current envelope",
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: ["All request methods"] },
          compat: { answers: ["Keep current envelope"] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: ["All request methods"] },
            compat: { answers: ["Keep current envelope"] },
          },
        },
      }),
    );
  });

  it("preserves explicit empty multi-select answers", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: [],
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: [] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: [] },
          },
        },
      }),
    );
  });

  it("retains user-input state when the JSON-RPC response write fails", async () => {
    const { manager, context, writeMessage, emitEvent } = createPendingUserInputHarness();
    const requestId = ApprovalRequestId.makeUnsafe("req-user-input-1");
    writeMessage.mockRejectedValueOnce(new Error("stdin disconnected"));

    await expect(
      manager.respondToUserInput(asThreadId("thread_1"), requestId, { scope: "All" }),
    ).rejects.toThrow("stdin disconnected");

    expect(context.pendingUserInputs.has(requestId)).toBe(true);
    expect(
      (
        context as typeof context & {
          nativeRequestCorrelations: Map<string, { resolvedLocally: boolean }>;
        }
      ).nativeRequestCorrelations.get("42")?.resolvedLocally,
    ).toBe(false);
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it("tracks file-read approval requests with the correct method", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        sessionId: "sess_1",
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
      context.session.threadId,
      context,
    );
    type ApprovalRequestContext = {
      session: typeof context.session;
      pendingApprovals: typeof context.pendingApprovals;
      pendingUserInputs: typeof context.pendingUserInputs;
    };

    (
      manager as unknown as {
        handleServerRequest: (
          context: ApprovalRequestContext,
          request: Record<string, unknown>,
        ) => void;
      }
    ).handleServerRequest(context, {
      jsonrpc: "2.0",
      id: 42,
      method: "item/fileRead/requestApproval",
      params: {},
    });

    const request = Array.from(context.pendingApprovals.values())[0];
    expect(request?.requestKind).toBe("file-read");
    expect(request?.method).toBe("item/fileRead/requestApproval");
    expect(request?.responseKind).toBe("decision");
  });

  it("tracks permission approval requests with requested permissions", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        sessionId: "sess_1",
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
      context.session.threadId,
      context,
    );
    type ApprovalRequestContext = {
      session: typeof context.session;
      pendingApprovals: typeof context.pendingApprovals;
      pendingUserInputs: typeof context.pendingUserInputs;
    };

    (
      manager as unknown as {
        handleServerRequest: (
          context: ApprovalRequestContext,
          request: Record<string, unknown>,
        ) => void;
      }
    ).handleServerRequest(context, {
      jsonrpc: "2.0",
      id: 44,
      method: "item/permissions/requestApproval",
      params: {
        permissions: {
          network: true,
        },
      },
    });

    const request = Array.from(context.pendingApprovals.values())[0];
    expect(request?.requestKind).toBe("permission");
    expect(request?.method).toBe("item/permissions/requestApproval");
    expect(request?.responseKind).toBe("permissions");
    expect(request?.requestedPermissions).toEqual({ network: true });
  });

  it("drops malformed permission profiles at ingress", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        sessionId: "sess_1",
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
      context.session.threadId,
      context,
    );
    type ApprovalRequestContext = {
      session: typeof context.session;
      pendingApprovals: typeof context.pendingApprovals;
      pendingUserInputs: typeof context.pendingUserInputs;
    };

    (
      manager as unknown as {
        handleServerRequest: (
          context: ApprovalRequestContext,
          request: Record<string, unknown>,
        ) => void;
      }
    ).handleServerRequest(context, {
      jsonrpc: "2.0",
      id: 45,
      method: "item/permissions/requestApproval",
      params: {
        permissions: ["network"],
      },
    });

    const request = Array.from(context.pendingApprovals.values())[0];
    expect(request?.requestKind).toBe("permission");
    expect(request?.requestedPermissions).toBeUndefined();
  });
});

describe.skipIf(!process.env.CODEX_BINARY_PATH)("startSession live Codex resume", () => {
  it("keeps prior thread history when resuming with a changed runtime mode", async () => {
    const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "codex-live-resume-"));
    writeFileSync(path.join(workspaceDir, "README.md"), "hello\n", "utf8");

    const manager = new CodexAppServerManager();
    const hydrationWarnings: ProviderEvent[] = [];
    manager.on("event", (event: ProviderEvent) => {
      if (
        event.method === "deprecationNotice" &&
        JSON.stringify(event.payload).includes("Full-history hydration")
      ) {
        hydrationWarnings.push(event);
      }
    });

    try {
      const firstSession = await manager.startSession({
        threadId: asThreadId("thread-live"),
        provider: "codex",
        cwd: workspaceDir,
        runtimeMode: "full-access",
        providerOptions: {
          codex: {
            ...(process.env.CODEX_BINARY_PATH ? { binaryPath: process.env.CODEX_BINARY_PATH } : {}),
            ...(process.env.CODEX_HOME_PATH ? { homePath: process.env.CODEX_HOME_PATH } : {}),
          },
        },
      });

      const firstTurn = await manager.sendTurn({
        threadId: firstSession.threadId,
        input: `Reply with exactly the word ALPHA ${randomUUID()}`,
      });

      expect(firstTurn.threadId).toBe(firstSession.threadId);

      await vi.waitFor(
        async () => {
          const snapshot = await manager.readThread(firstSession.threadId);
          expect(snapshot.turns.length).toBeGreaterThan(0);
        },
        { timeout: 120_000, interval: 1_000 },
      );

      const firstSnapshot = await manager.readThread(firstSession.threadId);
      const originalThreadId = firstSnapshot.threadId;
      const originalTurnCount = firstSnapshot.turns.length;

      manager.stopSession(firstSession.threadId);
      // Fresh-thread stores may reject pagination and require legacy hydration.
      // After resume this CLI exposes a paginated store.
      hydrationWarnings.length = 0;

      const resumedSession = await manager.startSession({
        threadId: firstSession.threadId,
        provider: "codex",
        cwd: workspaceDir,
        runtimeMode: "approval-required",
        resumeCursor: firstSession.resumeCursor,
        providerOptions: {
          codex: {
            ...(process.env.CODEX_BINARY_PATH ? { binaryPath: process.env.CODEX_BINARY_PATH } : {}),
            ...(process.env.CODEX_HOME_PATH ? { homePath: process.env.CODEX_HOME_PATH } : {}),
          },
        },
      });

      expect(resumedSession.threadId).toBe(firstSession.threadId);

      const resumedSnapshotBeforeTurn = await manager.readThread(resumedSession.threadId);
      expect(resumedSnapshotBeforeTurn.threadId).toBe(originalThreadId);
      expect(resumedSnapshotBeforeTurn.turns.length).toBeGreaterThanOrEqual(originalTurnCount);

      await manager.sendTurn({
        threadId: resumedSession.threadId,
        input: `Reply with exactly the word BETA ${randomUUID()}`,
      });

      await vi.waitFor(
        async () => {
          const snapshot = await manager.readThread(resumedSession.threadId);
          expect(snapshot.turns.length).toBeGreaterThan(originalTurnCount);
        },
        { timeout: 120_000, interval: 1_000 },
      );
      expect(hydrationWarnings).toEqual([]);
    } finally {
      manager.stopAll();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }, 180_000);
});

it("drains replaced provider sources without closing their replacement", () => {
  const manager = new CodexAppServerManager();
  const output = Object.assign(new EventEmitter(), { close: vi.fn(), finish: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
  const context = {
    session: { threadId: "replaced" },
    stopping: false,
    output,
    child,
    writer: { close: vi.fn() },
    pending: new Map(),
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    nativeRequestCorrelations: new Map(),
  };
  const internal = manager as unknown as {
    sessions: Map<string, unknown>;
    attachProcessListeners: (context: unknown) => void;
    handleStdoutLine: (...args: unknown[]) => void;
    emitErrorEvent: (...args: unknown[]) => void;
    emitLifecycleEvent: (...args: unknown[]) => void;
  };
  const stdout = vi.spyOn(internal, "handleStdoutLine").mockImplementation(() => {});
  const errors = vi.spyOn(internal, "emitErrorEvent");
  const lifecycle = vi.spyOn(internal, "emitLifecycleEvent");
  internal.sessions.set("replaced", context);
  internal.attachProcessListeners(context);
  const replacement = { session: { threadId: "replaced" } };
  internal.sessions.set("replaced", replacement);
  output.emit("line", '{"method":"turn/completed"}');
  child.stderr.emit("data", Buffer.from("ERROR old process"));
  child.emit("error", new Error("old process"));
  child.emit("exit", 1, null);
  child.emit("close", 1, null);
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(errors.mock.calls.every((call) => call[1] === "process/stderr")).toBe(true);
  expect(lifecycle).toHaveBeenCalledTimes(1);
  expect(internal.sessions.get("replaced")).toBe(replacement);
});
it("ends the session when codex app-server sends a message over the size cap", () => {
  const manager = new CodexAppServerManager();
  const output = Object.assign(new EventEmitter(), { close: vi.fn(), finish: vi.fn() });
  const child = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    killed: false,
    exitCode: null,
    signalCode: null,
    pid: undefined,
    kill: vi.fn(() => true),
  });
  const writerClose = vi.fn();
  const context = {
    session: { threadId: "oversized" },
    stopping: false,
    output,
    child,
    writer: { close: writerClose },
    pending: new Map(),
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    nativeRequestCorrelations: new Map(),
  };
  const internal = manager as unknown as {
    sessions: Map<string, unknown>;
    attachProcessListeners: (context: unknown) => void;
    updateSession: (...args: unknown[]) => void;
    emitErrorEvent: (...args: unknown[]) => void;
    emitLifecycleEvent: (...args: unknown[]) => void;
  };
  const updates = vi.spyOn(internal, "updateSession").mockImplementation(() => {});
  const errors = vi.spyOn(internal, "emitErrorEvent").mockImplementation(() => {});
  const lifecycle = vi.spyOn(internal, "emitLifecycleEvent").mockImplementation(() => {});
  internal.sessions.set("oversized", context);
  internal.attachProcessListeners(context);
  output.emit("overflow", new Error("Provider stdout line exceeds the limit"));
  output.emit("close");
  child.stderr.emit("close");
  const message = `codex app-server sent a message larger than ${CODEX_MAX_INCOMING_MESSAGE_BYTES} bytes; the session was ended.`;
  expect(updates).toHaveBeenCalledWith(context, { status: "error", lastError: message });
  expect(errors).toHaveBeenCalledWith(context, "process/error", message);
  expect(writerClose).toHaveBeenCalledWith(new Error(message));
  expect(lifecycle).toHaveBeenCalledWith(context, "session/exited", message, undefined);
  expect(internal.sessions.has("oversized")).toBe(false);
});
describe("Release 5 native operations", () => {
  it("unarchives and retries a fork with identical parameters, without retrying other errors", async () => {
    const manager = new CodexAppServerManager();
    const fork = manager as unknown as {
      forkWithArchivedRecovery: (
        context: unknown,
        params: Record<string, unknown>,
        request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const params = { threadId: "archived", lastTurnId: "boundary", deferGoalContinuation: true };
    const request = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("session archived is archived. Run codex unarchive archived"),
      )
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ thread: { id: "forked" } });
    await expect(fork.forkWithArchivedRecovery({}, params, request)).resolves.toEqual({
      thread: { id: "forked" },
    });
    expect(request.mock.calls).toEqual([
      ["thread/fork", params],
      ["thread/unarchive", { threadId: "archived" }],
      ["thread/fork", params],
    ]);
    const failed = vi.fn().mockRejectedValue(new Error("connection lost"));
    await expect(fork.forkWithArchivedRecovery({}, params, failed)).rejects.toThrow(
      "connection lost",
    );
    expect(failed).toHaveBeenCalledTimes(1);
  });
  it.each(["receipt", "history"] as const)(
    "preserves cancellation while awaiting %s before sample dispatch",
    async (phase) => {
      const { manager, context, sendRequest } = createThreadControlHarness();
      Object.assign(context, { cliVersion: "0.166.0", nextRequestId: 12 });
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      const receipt =
        phase === "receipt"
          ? async () => {
              entered = true;
              await barrier;
            }
          : undefined;
      sendRequest.mockImplementation(async (_context, method) => {
        if (method === "thread/turns/list") {
          if (phase === "history") {
            entered = true;
            await barrier;
          }
          return { data: [{ id: "last", status: "completed" }] };
        }
        throw new Error("No sample should be dispatched.");
      });
      const pending = manager.executeNativeOperation(asideInput, receipt).catch((error) => error);
      await vi.waitFor(() => expect(entered).toBe(true));
      await manager.interruptTurn(asThreadId("thread_1"));
      release();
      expect(await pending).toMatchObject({
        nativeOperationCancelled: true,
        deliveryCertainty: "not_sent",
      });
      expect(context).toMatchObject({ samplePreparing: false });
      expect(sendRequest.mock.calls.some((call) => call[1] === "thread/sample")).toBe(false);
    },
  );
  it("keeps the actual sample RPC pending past the control timeout and accepts a late response", async () => {
    vi.useFakeTimers();
    const manager = new CodexAppServerManager();
    const context = { nextRequestId: 1, pending: new Map() };
    const internal = manager as unknown as {
      sendRequest(context: unknown, method: string, params: unknown): Promise<unknown>;
      handleResponse(context: unknown, response: unknown): void;
      writeMessage(...args: unknown[]): Promise<void>;
    };
    const write = vi.spyOn(internal, "writeMessage").mockResolvedValue();
    try {
      let settled = false;
      const pending = internal.sendRequest(context, "thread/sample", {}).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(settled).toBe(false);
      expect(context.pending.size).toBe(1);
      internal.handleResponse(context, { id: 1, result: { text: "Late answer" } });
      expect(await pending).toEqual({ text: "Late answer" });
      expect(context.pending.size).toBe(0);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      write.mockRestore();
    }
  });
  it("interrupts an aside and waits for its sample response before releasing the waiter", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    Object.assign(context, { cliVersion: "0.166.0", nextRequestId: 12 });
    let finish!: (value: unknown) => void;
    sendRequest.mockImplementation(async (_context, method) => {
      if (method === "thread/turns/list") return { data: [{ id: "last", status: "completed" }] };
      if (method === "thread/sample")
        return new Promise((resolve) => {
          finish = resolve;
        });
      return {};
    });
    const result = manager.executeNativeOperation(asideInput).catch((error) => error);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    let settled = false;
    const cancel = manager.interruptTurn(asThreadId("thread_1")).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/sample/cancel", { requestId: 12 });
    finish({ text: null });
    await cancel;
    expect(await result).toMatchObject({ nativeOperationCancelled: true });
  });
  it.each(["memory", "usage"] as const)(
    "reads %s only through the existing session",
    async (kind) => {
      const { manager, context, requireSession, sendRequest } = createThreadControlHarness();
      Object.assign(context, { cliVersion: "0.166.0" });
      sendRequest.mockResolvedValue({ summary: "summary" });
      await manager.inspectNativeOperation({
        threadId: asThreadId("thread_1"),
        generation: 1,
        kind,
      });
      expect(requireSession).toHaveBeenCalledWith("thread_1");
      expect(sendRequest).toHaveBeenCalledWith(
        context,
        kind === "memory" ? "thread/memory/read" : "account/usage/read",
        { threadId: "thread_1" },
      );
    },
  );
  it("aborting the waiter cancels with the JSON-RPC request id", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    Object.assign(context, { cliVersion: "0.166.0", nextRequestId: 12 });
    let finish!: (value: unknown) => void;
    sendRequest.mockImplementation(async (_context, method) => {
      if (method === "thread/turns/list") return { data: [{ id: "last", status: "completed" }] };
      if (method === "thread/sample")
        return new Promise((resolve) => {
          finish = resolve;
        });
      return {};
    });
    const controller = new AbortController();
    const pending = manager
      .executeNativeOperation(asideInput, undefined, controller.signal)
      .catch((error) => error);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    controller.abort();
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/sample/cancel", { requestId: 12 });
    finish({ text: null, inputTokens: 4, outputTokens: 1, cachedInputTokens: 2 });
    expect(await pending).toMatchObject({ nativeOperationCancelled: true });
  });
  const asideInput = {
    threadId: asThreadId("thread_1"),
    operationId: "aside",
    generation: 1,
    command: { kind: "aside" as const, question: "Why?" },
  };
  it("streams only the matching sample, clamps persistent and clears an unusable answer", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    context.session.model = "gpt-6.3-astra";
    Object.assign(context, {
      cliVersion: "0.178.0",
      nextRequestId: 9,
      requestedRuntime: { effort: "persistent" },
    });
    const onText = vi.fn();
    const notify = (requestId: number, delta: string) =>
      (
        manager as unknown as { handleServerNotification: (ctx: unknown, event: unknown) => void }
      ).handleServerNotification(context, {
        method: "thread/sample/textDelta",
        params: { requestId, delta },
      });
    sendRequest.mockImplementation(async (_context, method) => {
      if (method === "thread/turns/list") return { data: [{ id: "last", status: "completed" }] };
      notify(8, "stale");
      notify(9, "provisional");
      await vi.waitFor(() => expect(onText).toHaveBeenCalledWith("provisional"));
      return { text: null };
    });
    const saved = vi.fn(async (_id: unknown, publish: () => void) => {
      publish();
      notify(9, "too late");
      await manager.interruptTurn(asideInput.threadId);
      throw new Error("confirmation failed");
    });
    await expect(
      manager.executeNativeOperation(asideInput, undefined, undefined, onText, saved),
    ).resolves.toMatchObject({ text: null, persistenceWarning: expect.any(String) });
    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "thread/sample",
      expect.objectContaining({ stream: true, effort: "low" }),
    );
    expect(saved).toHaveBeenCalledOnce();
    expect(onText.mock.calls).toEqual([["provisional"]]);
  });
  it.each(["completed", "failed", "interrupted"])(
    "samples a %s turn without a turn/start",
    async (status) => {
      const { manager, context, sendRequest } = createThreadControlHarness();
      Object.assign(context, { cliVersion: "0.166.0", nextRequestId: 9 });
      sendRequest.mockImplementation(async (_context, method) =>
        method === "thread/turns/list"
          ? { data: [{ id: "last", status }] }
          : { text: "Because.", inputTokens: 3, cachedInputTokens: 2, outputTokens: 1 },
      );
      expect(await manager.executeNativeOperation(asideInput)).toMatchObject({
        question: "Why?",
        text: "Because.",
      });
      expect(sendRequest).toHaveBeenCalledWith(context, "thread/sample", {
        threadId: "thread_1",
        expectedTurnId: "last",
        prompt: "Why?",
      });
      expect(sendRequest.mock.calls.some((call) => call[1] === "turn/start")).toBe(false);
    },
  );
  it("rejects unsupported and active sources before sampling", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    await expect(manager.executeNativeOperation(asideInput)).rejects.toThrow("0.166.0");
    Object.assign(context, { cliVersion: "0.166.0" });
    sendRequest.mockResolvedValue({ data: [{ id: "last", status: "inProgress" }] });
    await expect(manager.executeNativeOperation(asideInput)).rejects.toThrow("settled native turn");
    expect(sendRequest.mock.calls.some((call) => call[1] === "thread/sample")).toBe(false);
  });
  it("does not create a session to mark a missing thread read", async () => {
    const { manager, requireSession, sendRequest } = createThreadControlHarness();
    await manager.markNativeThreadRead(asThreadId("missing"));
    expect(requireSession).not.toHaveBeenCalled();
    expect(sendRequest).not.toHaveBeenCalled();
  });
  it("replaces a conflicted read revision without retrying", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    Object.assign(context, {
      cliVersion: "0.166.0",
      readState: { firstUnread: {}, revision: "old" },
    });
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("thread_1", context);
    sendRequest.mockRejectedValue(
      new CodexJsonRpcError("thread/readState/update", -32600, "Conflict", {
        reason: "readStateConflict",
        readState: { firstUnread: {}, revision: "new" },
      }),
    );
    await manager.markNativeThreadRead(asThreadId("thread_1"));
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(context).toMatchObject({ readState: { revision: "new" } });
  });
  it("marks only an unread supported live session", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    Object.assign(context, {
      cliVersion: "0.166.0",
      readState: { firstUnread: {}, revision: "seen" },
    });
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("thread_1", context);
    sendRequest.mockResolvedValue({});
    await manager.markNativeThreadRead(asThreadId("thread_1"));
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/readState/update", {
      threadId: "thread_1",
      expectedRevision: "seen",
      operation: { type: "read" },
    });
  });
});

describe("Release 4 native operations", () => {
  const input = (kind: "compact" | "review") => ({
    threadId: asThreadId("thread_1"),
    operationId: "native-operation",
    generation: 1,
    command:
      kind === "compact"
        ? { kind: "compact" as const }
        : { kind: "review" as const, target: { type: "uncommittedChanges" as const } },
  });
  const emit = (
    manager: CodexAppServerManager,
    method: string,
    payload: unknown,
    turnId = "control",
  ) =>
    manager.emit("event", {
      id: asEventId(randomUUID()),
      provider: "codex",
      threadId: asThreadId("thread_1"),
      kind: "notification",
      createdAt: "2026-10-09T00:00:00.000Z",
      method,
      payload,
      turnId: TurnId.makeUnsafe(turnId),
    });
  it("correlates early compaction events and persists the contextCompaction item identity", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const receipt = vi.fn(async (_value: unknown) => undefined);
    sendRequest.mockImplementation(async (_context, method) => {
      expect(method).toBe("thread/compact/start");
      emit(manager, "turn/started", { turn: { id: "control" } });
      emit(manager, "item/completed", { item: { id: "compact-item", type: "contextCompaction" } });
      emit(manager, "turn/completed", { turn: { id: "control", status: "completed" } });
      return {};
    });
    const result = await manager.executeNativeOperation(input("compact"), receipt);
    expect(result).toEqual({
      native: true,
      nativeTurnId: "control",
      nativeItemId: "compact-item",
      status: "completed",
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/compact/start", {
      threadId: "thread_1",
    });
    expect(receipt).toHaveBeenLastCalledWith({
      nativeThreadId: "thread_1",
      nativeTurnId: "control",
      nativeItemId: "compact-item",
    });
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("keeps review inline and accepts completion arriving before the RPC response", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockImplementation(async () => {
      emit(manager, "turn/started", { turn: { id: "control" } });
      emit(manager, "turn/completed", { turn: { id: "control", status: "completed" } });
      return { turn: { id: "control" }, reviewThreadId: "thread_1" };
    });
    expect(await manager.executeNativeOperation(input("review"))).toMatchObject({
      status: "completed",
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "review/start", {
      threadId: "thread_1",
      delivery: "inline",
      target: { type: "uncommittedChanges" },
    });
    expect(manager.listenerCount("event")).toBe(0);
  });
  it.each(["review", "compact"] as const)(
    "waits beyond two minutes for a healthy %s",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const { manager, sendRequest } = createThreadControlHarness();
        sendRequest.mockResolvedValue({ turn: { id: "control" } });
        let settled = false;
        const pending = manager.executeNativeOperation(input(kind)).then((value) => {
          settled = true;
          return value;
        });
        await vi.advanceTimersByTimeAsync(180_000);
        expect(settled).toBe(false);
        if (kind === "compact")
          emit(manager, "item/completed", {
            item: { id: "compact-item", type: "contextCompaction" },
          });
        emit(manager, "turn/completed", { turn: { id: "control", status: "completed" } });
        expect(await pending).toMatchObject({ status: "completed" });
        expect(manager.listenerCount("event")).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("removes listeners when review dispatch fails", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockRejectedValue(new Error("Lost response"));
    await expect(manager.executeNativeOperation(input("review"))).rejects.toThrow("Lost response");
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("cancels a waiter without pretending the native operation settled", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({});
    const abort = new AbortController();
    const pending = manager.executeNativeOperation(input("compact"), undefined, abort.signal);
    await Promise.resolve();
    await Promise.resolve();
    abort.abort();
    await expect(pending).rejects.toThrow("reconcile");
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("does not call a completed control turn a compaction without its boundary item", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockImplementation(async () => {
      emit(manager, "turn/started", { turn: { id: "control" } });
      emit(manager, "turn/completed", { turn: { id: "control", status: "completed" } });
      return {};
    });
    await expect(manager.executeNativeOperation(input("compact"))).rejects.toThrow(
      "contextCompaction",
    );
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("holds goal execution until both the budget notification and its last turn settle", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({});
    let settled = false;
    const pending = manager
      .executeNativeOperation({
        ...input("compact"),
        command: { kind: "goalSet", objective: "Goal", tokenBudget: 100 },
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await Promise.resolve();
    await Promise.resolve();
    emit(manager, "turn/started", { turn: { id: "control" } });
    emit(manager, "thread/goal/updated", { goal: { objective: "Goal", status: "budgetLimited" } });
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(manager, "turn/completed", { turn: { id: "control", status: "completed" } });
    expect(await pending).toEqual({ goal: { objective: "Goal", status: "budgetLimited" } });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/goal/set", {
      threadId: "thread_1",
      objective: "Goal",
      tokenBudget: 100,
      status: "active",
      origin: "user",
    });
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("clears goal ownership and listeners on dispatch refusal and abort", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const command = {
      ...input("compact"),
      command: { kind: "goalSet" as const, objective: "Goal", tokenBudget: 100 },
    };
    sendRequest.mockRejectedValueOnce(new Error("Rejected"));
    await expect(manager.executeNativeOperation(command)).rejects.toThrow("Rejected");
    expect((context as typeof context & { nativeGoalActive?: boolean }).nativeGoalActive).toBe(
      false,
    );
    expect(manager.listenerCount("event")).toBe(0);
    sendRequest.mockResolvedValue({});
    const abort = new AbortController();
    const pending = manager.executeNativeOperation(command, undefined, abort.signal);
    await Promise.resolve();
    await Promise.resolve();
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect((context as typeof context & { nativeGoalActive?: boolean }).nativeGoalActive).toBe(
      false,
    );
    expect(manager.listenerCount("event")).toBe(0);
  });
  it("marks a local unsupported operation as not sent", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    await expect(
      manager.executeNativeOperation({
        ...input("compact"),
        command: { kind: "stopTask", taskId: "task" },
      }),
    ).rejects.toMatchObject({ deliveryCertainty: "not_sent" });
    expect(sendRequest).not.toHaveBeenCalled();
  });
  it("keeps native attachment contents out of inspection", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({
      attachments: [
        {
          id: "a",
          attachmentType: "file",
          identityKey: "key",
          payload: { content: "PRIVATE_CONTENT" },
        },
      ],
    });
    const result = await manager.inspectNativeOperation({
      threadId: asThreadId("thread_1"),
      generation: 1,
      kind: "attachments",
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_CONTENT");
    expect(result).toMatchObject({ attachments: [{ id: "a", source: "codex" }] });
  });
  it("syncs a changed title once and ignores unknown-method errors", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({});
    await manager.renameThread(asThreadId("thread_1"), "Title");
    await manager.renameThread(asThreadId("thread_1"), "Title");
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/name/set", {
      threadId: "thread_1",
      name: "Title",
    });
  });
});

it("keeps the review/start identity when Codex starts a transport control turn with a different id", async () => {
  const { manager, sendRequest } = createThreadControlHarness();
  sendRequest.mockResolvedValue({ turn: { id: "review-turn" }, reviewThreadId: "thread_1" });
  const input = {
    threadId: asThreadId("thread_1"),
    operationId: "review-identity",
    generation: 1,
    command: { kind: "review" as const, target: { type: "uncommittedChanges" as const } },
  };
  const pending = manager.executeNativeOperation(input);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const emit = (method: string, id: string) =>
    manager.emit("event", {
      id: asEventId(randomUUID()),
      provider: "codex",
      threadId: asThreadId("thread_1"),
      kind: "notification",
      createdAt: "2026-10-09T00:00:00.000Z",
      method,
      turnId: TurnId.makeUnsafe(id),
      payload: { turn: { id, status: method === "turn/completed" ? "completed" : "inProgress" } },
    });
  emit("turn/started", "transport-control-turn");
  emit("turn/completed", "review-turn");
  expect(await pending).toMatchObject({ nativeTurnId: "review-turn", status: "completed" });
  expect(manager.listenerCount("event")).toBe(0);
});

it.each([false, true])(
  "reads a bounded, presented native child page (moderated: %s)",
  async (moderated) => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    Object.assign(context, { childThreadIds: new Set(["native-child"]) });
    sendRequest.mockResolvedValue({
      data: [
        {
          item: {
            type: "agentMessage",
            text: "first page",
            ...(moderated
              ? { moderation: { moderated: true, display: { mode: "block", version: 1 } } }
              : {}),
          },
        },
        { item: { text: "x".repeat(70_000) } },
      ],
      nextCursor: "next-native-page",
    });
    const page = await manager.inspectNativeOperation({
      threadId: asThreadId("thread_1"),
      generation: 1,
      kind: "task",
      nativeId: "native-child",
      cursor: "current-native-page",
      limit: 2,
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/items/list", {
      threadId: "native-child",
      cursor: "current-native-page",
      limit: 2,
      sortDirection: "asc",
    });
    expect(page).toMatchObject({
      data: [
        {
          item: {
            type: "agentMessage",
            text: moderated ? "Codex blocked this response." : "first page",
          },
        },
        { omitted: true, reason: "Native output exceeds the page limit." },
      ],
      nextCursor: "next-native-page",
    });
    expect(sendRequest).toHaveBeenCalledTimes(1);
  },
);

it.each(
  ["started", "interacted", "completed", "interrupted"].flatMap((kind) => [
    {
      kind,
      type: "subAgentActivity",
      identity: { agentThreadId: "native-child", agentPath: "/root/child" },
    },
    {
      kind,
      type: "sub_agent_activity",
      identity: { agent_thread_id: " native-child ", agent_path: " /root/child " },
    },
  ]),
)(
  "registers children from parent subagent activity ($type, $kind) for transcript reads",
  async ({ kind, type, identity }) => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    const threadId = asThreadId("thread_1");
    (manager as unknown as { sessions: Map<ThreadId, unknown> }).sessions.set(threadId, context);
    vi.spyOn(
      manager as unknown as { emitEvent: (...args: unknown[]) => void },
      "emitEvent",
    ).mockImplementation(() => {});
    const notify = (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: unknown) => void;
      }
    ).handleServerNotification.bind(manager);
    notify(context, {
      method: "item/completed",
      params: {
        threadId: "thread_1",
        item: {
          type,
          kind,
          ...identity,
        },
      },
    });
    expect(updateSession).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        resumeCursor: { threadId: "thread_1", childThreadIds: ["native-child"] },
      }),
    );
    sendRequest.mockResolvedValue({ data: [], nextCursor: null });
    expect(await manager.readChildThreadItems(threadId, "native-child", null, 50)).toEqual({
      data: [],
      nextCursor: null,
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/items/list", {
      threadId: "native-child",
      cursor: null,
      limit: 50,
      sortDirection: "asc",
    });
    expect(await manager.readChildThreadItems(threadId, "foreign-child", null, 50)).toBeNull();
  },
);

it.each([
  { threadId: "other-parent", kind: "started", agentPath: "/root/child" },
  { threadId: "review-1", kind: "started", agentPath: "/root/child" },
  { threadId: undefined, kind: "started", agentPath: "/root/child" },
  { threadId: "thread_1", kind: "unknown", agentPath: "/root/child" },
  { threadId: "thread_1", kind: "started", agentPath: "" },
  { threadId: "thread_1", kind: "started", agentPath: "  " },
  { threadId: "thread_1", kind: "started", agentPath: "/root/child", agentThreadId: "  " },
  { threadId: "thread_1", kind: "started", agentPath: "/root/child", missingPrimary: true },
  { threadId: "thread_1", kind: "started", agentPath: "/root/child", type: "collab agent" },
  { threadId: "thread_1", kind: "collab agent", agentPath: "/root/child", type: undefined },
])(
  "refuses foreign or malformed subagent ownership ($threadId, $kind, $agentPath)",
  async (input) => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    Object.assign(context, { reviewThreadIds: new Set(["review-1"]) });
    if ("missingPrimary" in input) Object.assign(context.session, { resumeCursor: {} });
    const threadId = asThreadId("thread_1");
    (manager as unknown as { sessions: Map<ThreadId, unknown> }).sessions.set(threadId, context);
    vi.spyOn(
      manager as unknown as { emitEvent: (...args: unknown[]) => void },
      "emitEvent",
    ).mockImplementation(() => {});
    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: unknown) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        threadId: input.threadId,
        item: {
          type: "type" in input ? input.type : "subAgentActivity",
          kind: input.kind,
          agentThreadId: "agentThreadId" in input ? input.agentThreadId : "foreign-child",
          agentPath: input.agentPath,
          receiverThreadIds: ["foreign-child"],
        },
      },
    });
    expect(await manager.readChildThreadItems(threadId, "foreign-child", null, 50)).toBeNull();
    expect(sendRequest).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
  },
);

it("persists new child ownership at capacity without refreshing duplicate activity", async () => {
  const { manager, context, updateSession, sendRequest } = createThreadControlHarness();
  const threadId = asThreadId("thread_1");
  const children = new Set(Array.from({ length: 512 }, (_, i) => "child-" + i));
  Object.assign(context, { childThreadIds: children });
  (manager as unknown as { sessions: Map<ThreadId, unknown> }).sessions.set(threadId, context);
  vi.spyOn(
    manager as unknown as { emitEvent: (...args: unknown[]) => void },
    "emitEvent",
  ).mockImplementation(() => {});
  const notify = (
    manager as unknown as {
      handleServerNotification: (context: unknown, notification: unknown) => void;
    }
  ).handleServerNotification.bind(manager);
  const notification = {
    method: "item/completed",
    params: {
      threadId: "thread_1",
      item: {
        type: "subAgentActivity",
        kind: "completed",
        agentThreadId: "newest-child",
        agentPath: "/root/newest",
      },
    },
  };
  notify(context, notification);
  expect(children.size).toBe(512);
  expect(children.has("child-0")).toBe(false);
  expect(children.has("newest-child")).toBe(true);
  expect(updateSession).toHaveBeenCalledWith(context, {
    resumeCursor: { threadId: "thread_1", childThreadIds: [...children] },
  });
  notify(context, notification);
  expect(updateSession).toHaveBeenCalledTimes(1);
  sendRequest.mockResolvedValue({ data: [], nextCursor: null });
  expect(await manager.readChildThreadItems(threadId, "newest-child", null, 50)).toEqual({
    data: [],
    nextCursor: null,
  });
  expect(await manager.readChildThreadItems(threadId, "child-0", null, 50)).toBeNull();
});

it("reads raw child transcript pages with ownership and envelope checks", async () => {
  const { manager, context, sendRequest } = createThreadControlHarness();
  const threadId = asThreadId("thread_1");
  const sessions = (manager as unknown as { sessions: Map<ThreadId, unknown> }).sessions;
  sessions.set(threadId, context);
  Object.assign(context, { childThreadIds: new Set(["native-child"]) });
  const data = [
    {
      id: "command",
      type: "commandExecution",
      command: "pwd",
      aggregatedOutput: "x".repeat(100000),
    },
  ];
  sendRequest.mockResolvedValue({ data, nextCursor: "next" });
  expect(await manager.readChildThreadItems(threadId, "native-child", null, 50)).toEqual({
    data,
    nextCursor: "next",
  });
  expect(await manager.readChildThreadItems(threadId, "foreign-child", null, 50)).toBeNull();
  expect(sendRequest).toHaveBeenCalledTimes(1);
  sendRequest.mockResolvedValue({});
  await expect(manager.readChildThreadItems(threadId, "native-child", null, 50)).rejects.toThrow(
    "Invalid child transcript page",
  );
  sendRequest.mockRejectedValue(
    new CodexJsonRpcError("thread/items/list", -32601, "not available"),
  );
  expect(await manager.readChildThreadItems(threadId, "native-child", null, 50)).toBe(
    "unsupported-provider",
  );
});

it.each(["0.144.3", "0.147.0", "0.160.1", "0.162.0", "0.170.0"])(
  "never sends fork-only goal deferral fields on resume for %s",
  (cliVersion) => {
    const params = buildCodexThreadOpenRequestParams({
      resumeThreadId: "thread",
      runtimeMode: "full-access",
      cliVersion,
    });
    expect("deferGoalContinuation" in params.resume!).toBe(false);
  },
);

describe("session catalog paging and effective fallback", () => {
  it.each(["fresh recovery", "resume", "refresh failure", "same provider"] as const)(
    "binds catalog metadata to the opened provider (%s)",
    async (scenario) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-provider-refresh-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
      const manager = new CodexAppServerManager();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => string },
        "assertSupportedCodexCliVersion",
      ).mockReturnValue("0.170.0");
      const openedProvider = scenario === "same provider" ? "old" : "new";
      const events: ProviderEvent[] = [];
      manager.on("event", (event) => events.push(event));
      const requests = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockImplementation(async (_context, method, params) => {
          if (method === "thread/resume" && scenario === "fresh recovery")
            throw new Error("thread/resume failed: thread not found");
          if (method === "thread/start" || method === "thread/resume")
            return { thread: { id: "opened", modelProvider: openedProvider }, serviceTier: null };
          if (method === "model/list") {
            const selected = (params as { modelProvider?: string }).modelProvider;
            if (selected === "new" && scenario === "refresh failure")
              throw new Error("catalog offline");
            return {
              data: [
                {
                  model: "gpt-fresh",
                  limits: { contextWindowTokens: selected === "new" ? 872_000 : 100_000 },
                  supportedReasoningEfforts: [],
                  serviceTiers: selected === "old" ? [{ id: "priority" }] : [],
                },
              ],
              nextCursor: null,
            };
          }
          if (method === "turn/start") return { turn: { id: "turn" } };
          return {};
        });
      const fallback = createReportedCodexModelCapabilities({
        model: "gpt-fresh",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [{ id: "priority" }],
      });
      try {
        const session = await manager.startSession({
          threadId: asThreadId("provider-refresh"),
          model: "gpt-fresh",
          serviceTier: "fast",
          cwd: directory,
          runtimeMode: "full-access",
          resumeCursor: { threadId: "saved", f5ModelProvider: "old" },
          providerOptions: { codex: { binaryPath } },
          effectiveModelCapabilities: new Map([["gpt-fresh", fallback]]),
        });
        expect(session.resumeCursor).toMatchObject({ f5ModelProvider: openedProvider });
        for (const call of requests.mock.calls.filter(
          (call) => call[1] === "thread/start" || call[1] === "thread/resume",
        ))
          expect(call[2]).not.toHaveProperty("serviceTier");
        expect(
          events.find((event) => event.method === "session/configured")?.payload,
        ).toMatchObject({ config: { serviceTier: null } });
        const catalogs = requests.mock.calls.filter((call) => call[1] === "model/list");
        expect(
          catalogs.map((call) => (call[2] as { modelProvider: string }).modelProvider),
        ).toEqual(scenario === "same provider" ? ["old"] : ["old", "new"]);
        await manager.sendTurn({
          threadId: asThreadId("provider-refresh"),
          input: "hello",
          effort: "high",
        });
        const turn = requests.mock.calls.find((call) => call[1] === "turn/start")?.[2];
        if (scenario === "refresh failure")
          expect(turn).toMatchObject({ effort: "high", serviceTier: "priority" });
        else
          expect(turn).toMatchObject({
            serviceTier: scenario === "same provider" ? "priority" : null,
          });
      } finally {
        await cleanupCodexFixture(manager, directory);
      }
    },
  );
  it.each(["partial", "failed", "paged"] as const)(
    "uses fresh restrictions and hidden later-page metadata: %s",
    async (mode) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "codex-catalog-review-"));
      const binaryPath = path.join(directory, "codex.cjs");
      writeFileSync(binaryPath, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
      const manager = new CodexAppServerManager();
      const events: ProviderEvent[] = [];
      manager.on("event", (event) => events.push(event));
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => void },
        "assertSupportedCodexCliVersion",
      ).mockImplementation(() => {});
      let pages = 0;
      const requests = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockImplementation(async (_context, method) => {
          if (method === "model/list") {
            if (mode === "failed") throw new Error("offline");
            if (pages++ === 0)
              return {
                data: [
                  {
                    model: mode === "paged" ? "gpt-other" : "gpt-fresh",
                    supportedReasoningEfforts: [],
                    serviceTiers: [],
                  },
                ],
                nextCursor: "second",
              };
            if (mode === "partial") throw new Error("page two offline");
            return {
              data: [
                {
                  model: "gpt-fresh",
                  hidden: true,
                  limits: { contextWindowTokens: 872_000 },
                  supportedReasoningEfforts: [],
                  serviceTiers: [{ id: "priority" }],
                },
              ],
              nextCursor: null,
            };
          }
          if (method === "thread/start") return { thread: { id: "provider-thread" } };
          if (method === "turn/start") return { turn: { id: "turn" } };
          return {};
        });
      const fallback = createReportedCodexModelCapabilities({
        model: "gpt-fresh",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [{ id: "priority" }],
      });
      try {
        await manager.startSession({
          threadId: asThreadId("review"),
          model: "gpt-fresh",
          serviceTier: "fast",
          cwd: directory,
          runtimeMode: "full-access",
          providerOptions: { codex: { binaryPath } },
          effectiveModelCapabilities: new Map([["gpt-fresh", fallback]]),
        });
        await manager.sendTurn({
          threadId: asThreadId("review"),
          input: "hello",
          model: "gpt-fresh",
          effort: "high",
          serviceTier: "fast",
        });
        const turn = requests.mock.calls.find((call) => call[1] === "turn/start")?.[2] as Record<
          string,
          unknown
        >;
        expect(turn.serviceTier).toBe(mode === "partial" ? null : "priority");
        if (mode === "failed") expect(turn.effort).toBe("high");
        else expect(turn).not.toHaveProperty("effort");
        const configured = events.find((event) => event.method === "session/configured")
          ?.payload as { config: Record<string, unknown> };
        expect(configured.config.serviceTier).toBe(mode === "partial" ? null : "priority");
        if (mode === "paged") expect(configured.config.modelContextWindowTokens).toBe(872_000);
      } finally {
        await cleanupCodexFixture(manager, directory);
      }
    },
  );
});

it("stamps MCP startup notifications from their emitting Codex context", () => {
  const { manager, context } = createSendTurnHarness();
  const emitting = {
    ...context,
    mcpEventIdentity: { providerInstanceId: "old-account", sessionGeneration: 1 },
  };
  const managerInternals = manager as unknown as {
    sessions: Map<string, unknown>;
    handleServerNotification: (context: unknown, notification: unknown) => void;
  };
  managerInternals.sessions.set(context.session.threadId, {
    ...context,
    mcpEventIdentity: { providerInstanceId: "new-account", sessionGeneration: 2 },
  });
  const events: ProviderEvent[] = [];
  manager.on("event", (event) => events.push(event));
  managerInternals.handleServerNotification(emitting, {
    method: "mcpServer/startupStatus/updated",
    params: { name: "docs", status: "ready" },
  });
  expect(events[0]?.payload).toMatchObject({
    providerInstanceId: "old-account",
    sessionGeneration: 1,
  });
});

describe("Codex process settlement and source draining", () => {
  function fixture() {
    const manager = new CodexAppServerManager();
    const output = Object.assign(new EventEmitter(), { close: vi.fn(), finish: vi.fn() });
    const child = Object.assign(new EventEmitter(), {
      stdout: { destroy: vi.fn() },
      stdin: { destroy: vi.fn() },
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
    });
    const reject = vi.fn();
    const timeout = setTimeout(() => reject(new Error("late timeout")), 60_000);
    const context = {
      session: {
        threadId: "draining",
        status: "running",
        activeTurnId: TurnId.makeUnsafe("draining-turn"),
      },
      stopping: false,
      output,
      child,
      writer: { close: vi.fn() },
      pending: new Map([[1, { timeout, reject }]]),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      nativeRequestCorrelations: new Map(),
    };
    const internal = manager as unknown as {
      sessions: Map<string, unknown>;
      attachProcessListeners: (context: unknown) => void;
      handleStdoutLine: (...args: unknown[]) => void;
      emitLifecycleEvent: (...args: unknown[]) => void;
      emitErrorEvent: (...args: unknown[]) => void;
    };
    internal.sessions.set("draining", context);
    const lines = vi.spyOn(internal, "handleStdoutLine").mockImplementation(() => {});
    const lifecycle = vi.spyOn(internal, "emitLifecycleEvent").mockImplementation(() => {});
    const errors = vi.spyOn(internal, "emitErrorEvent").mockImplementation(() => {});
    internal.attachProcessListeners(context);
    return { context, output, child, reject, internal, lines, lifecycle, errors };
  }

  it("drains an 8,690-line stderr burst split across UTF-8 chunks without blocking stdout or exit", () => {
    const f = fixture();
    const burst = Buffer.from(
      "2026-11-17T11:06:44.701708Z ERROR codex_core::tools::router: apply_patch verification failed\n" +
        "import { Source } from './source'; // 🙂\n".repeat(8690),
    );
    const split = burst.indexOf(Buffer.from("🙂")) + 2;
    f.child.stderr.emit("data", burst.subarray(0, split));
    f.child.stderr.emit("data", burst.subarray(split, split + 100003));
    f.output.emit("line", '{"jsonrpc":"2.0","method":"turn/completed"}');
    f.child.stderr.emit("data", burst.subarray(split + 100003));
    expect(f.errors).toHaveBeenCalledTimes(8691);
    expect(f.errors.mock.calls.some((call) => String(call[2]).includes("�"))).toBe(false);
    expect(f.errors.mock.calls[1]?.[2]).toContain("🙂");
    expect(f.lines).toHaveBeenCalled();
    f.child.emit("exit", 0, null);
    f.child.stderr.emit("end");
    f.output.emit("close");
    expect(f.lifecycle).toHaveBeenCalledTimes(1);
    expect(f.reject).toHaveBeenCalledTimes(1);
  });

  it.each(["exit", "error"])(
    "settles written requests on %s before pipes close, including replaced contexts",
    (kind) => {
      const f = fixture();
      const replacement = { session: { threadId: "draining" } };
      f.internal.sessions.set("draining", replacement);
      if (kind === "exit") f.child.emit("exit", 1, null);
      else f.child.emit("error", new Error("dead"));
      expect(f.reject).toHaveBeenCalledTimes(1);
      expect(f.context.pending.size).toBe(0);
      f.child.emit("close");
      expect(f.internal.sessions.get("draining")).toBe(replacement);
      expect(f.lifecycle).toHaveBeenCalledTimes(1);
      expect(f.child.eventNames()).toEqual([]);
    },
  );
  it("includes launcher stderr in pending request failures and terminal events", () => {
    const f = fixture();
    const reason = "Error: Missing optional dependency @openai/codex-darwin-arm64.";
    f.child.stderr.emit(
      "data",
      Buffer.from("source excerpt\n" + reason + "\n at launcher\nNode.js v26\n"),
    );
    f.child.emit("exit", 1, null);
    expect(f.reject.mock.calls[0]?.[0].message).toContain(reason);
    f.output.emit("close");
    f.child.stderr.emit("end");
    expect(f.lifecycle).toHaveBeenCalledWith(
      f.context,
      "session/exited",
      expect.stringContaining(reason),
      TurnId.makeUnsafe("draining-turn"),
    );
  });

  it("retains late stderr in the terminal event and session error", () => {
    const f = fixture();
    f.child.emit("exit", 1, null);
    f.child.stderr.emit("data", Buffer.from("Error: invalid config"));
    f.output.emit("close");
    f.child.stderr.emit("end");
    expect(f.lifecycle).toHaveBeenCalledWith(
      f.context,
      "session/exited",
      expect.stringContaining("Error: invalid config"),
      TurnId.makeUnsafe("draining-turn"),
    );
    expect((f.context.session as { lastError?: string }).lastError).toContain(
      "Error: invalid config",
    );
  });

  it("publishes final output and split stderr after exit before one terminal event", () => {
    const f = fixture();
    f.child.stderr.emit("data", Buffer.from("ERROR final "));
    f.child.emit("exit", 0, null);
    expect(f.reject).toHaveBeenCalledTimes(1);
    expect(f.lifecycle).not.toHaveBeenCalled();
    f.output.emit("line", '{"method":"turn/completed"}');
    f.child.stderr.emit("data", Buffer.from("diagnostic\n"));
    expect(f.lines).toHaveBeenCalledTimes(1);
    expect(f.errors).toHaveBeenCalledWith(
      f.context,
      "process/stderr",
      expect.stringContaining("final diagnostic"),
    );
    f.child.emit("exit", 0, null);
    f.child.emit("error", new Error("duplicate"));
    f.output.emit("close");
    f.child.stderr.emit("end");
    expect(f.lifecycle).toHaveBeenCalledTimes(1);
    expect(f.lifecycle).toHaveBeenCalledWith(
      f.context,
      "session/exited",
      expect.any(String),
      TurnId.makeUnsafe("draining-turn"),
    );
    expect(f.context.session.activeTurnId).toBeUndefined();
    expect(f.internal.sessions.size).toBe(0);
    expect(f.context.pending.size).toBe(0);
    expect(f.child.eventNames()).toEqual([]);
    expect(f.output.listenerCount("line")).toBe(0);
    expect(f.child.stderr.listenerCount("data")).toBe(0);
  });
  it("fails pending requests promptly when stdout closes while the process keeps running", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const kill = vi.fn(() => true);
      Object.assign(f.child, { killed: false, exitCode: null, signalCode: null, kill });
      f.output.emit("close");
      await vi.advanceTimersByTimeAsync(CODEX_EXIT_STATUS_GRACE_MS - 1);
      expect(f.reject).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.reject).toHaveBeenCalledTimes(1);
      expect(f.reject.mock.calls[0]?.[0]).toMatchObject({ message: CODEX_STDOUT_ENDED_MESSAGE });
      expect(f.context.pending.size).toBe(0);
      expect(kill).toHaveBeenCalled();
      expect(f.errors).not.toHaveBeenCalled();
      // The exit that follows the kill is a signal, not a status to report.
      f.child.emit("exit", null, "SIGTERM");
      f.child.stderr.emit("close");
      expect(f.lifecycle).toHaveBeenCalledTimes(1);
      expect(f.lifecycle).toHaveBeenCalledWith(
        f.context,
        "session/exited",
        CODEX_STDOUT_ENDED_MESSAGE,
        TurnId.makeUnsafe("draining-turn"),
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    [0, undefined],
    [3, "codex app-server exited (code=3, signal=null)."],
  ])("reports an exit code %s that arrives after the grace period", async (code, lastError) => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const kill = vi.fn(() => true);
      Object.assign(f.child, { killed: false, exitCode: null, signalCode: null, kill });
      f.output.emit("close");
      await vi.advanceTimersByTimeAsync(CODEX_EXIT_STATUS_GRACE_MS);
      expect(f.reject).toHaveBeenCalledTimes(1);
      f.child.emit("exit", code, null);
      f.child.stderr.emit("close");
      const message = `codex app-server exited (code=${code}, signal=null).`;
      expect(f.lifecycle).toHaveBeenCalledWith(
        f.context,
        "session/exited",
        message,
        TurnId.makeUnsafe("draining-turn"),
      );
      expect((f.context.session as { lastError?: string }).lastError).toBe(lastError);
      expect(f.errors).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports the exit status when it follows stdout closure within the grace period", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.output.emit("close");
      await vi.advanceTimersByTimeAsync(100);
      f.child.emit("exit", 1, null);
      expect(f.reject).toHaveBeenCalledTimes(1);
      expect(f.reject.mock.calls[0]?.[0]).toMatchObject({
        message: "codex app-server exited (code=1, signal=null).",
      });
      await vi.advanceTimersByTimeAsync(CODEX_EXIT_STATUS_GRACE_MS);
      expect(f.errors).not.toHaveBeenCalledWith(
        f.context,
        "process/error",
        CODEX_STDOUT_ENDED_MESSAGE,
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("closes hanging pipes at the drain deadline without leaking listeners", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.output.finish.mockImplementation(() => {
        f.output.emit("line", '{"method":"final"}');
        f.output.emit("close");
      });
      f.child.emit("error", new Error("failed without exit"));
      expect(f.context.pending.size).toBe(0);
      await vi.advanceTimersByTimeAsync(1_800);
      expect(f.lifecycle).toHaveBeenCalledTimes(1);
      expect(f.lines).toHaveBeenCalledWith(f.context, '{"method":"final"}');
      expect(f.lines.mock.invocationCallOrder[0]).toBeLessThan(
        f.lifecycle.mock.invocationCallOrder[0]!,
      );
      expect(f.child.eventNames()).toEqual([]);
      expect(f.child.stderr.eventNames()).toEqual([]);
      expect(f.output.eventNames()).toEqual([]);
      expect(f.child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(f.child.stderr.destroy).toHaveBeenCalledTimes(1);
      expect(f.child.stdin.destroy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("cancels a queued session start without releasing the preceding start's exclusion", async () => {
  const manager = new CodexAppServerManager();
  let release!: (session: ProviderSession) => void;
  const firstResult = new Promise<ProviderSession>((resolve) => {
    release = resolve;
  });
  const session = {
    threadId: asThreadId("cancel-start"),
    provider: "codex",
    status: "ready",
    runtimeMode: "full-access",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as const;
  const internal = manager as unknown as {
    startSessionUnlocked: (input: CodexAppServerStartSessionInput) => Promise<ProviderSession>;
  };
  const start = vi
    .spyOn(internal, "startSessionUnlocked")
    .mockImplementationOnce(() => firstResult)
    .mockResolvedValue(session);
  const input = { threadId: session.threadId, runtimeMode: "full-access" } as const;
  const first = manager.startSession(input);
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  const controller = new AbortController();
  const cancelled = manager.startSession(input, controller.signal);
  const rejection = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await rejection;
  const third = manager.startSession(input);
  await Promise.resolve();
  await Promise.resolve();
  expect(start).toHaveBeenCalledTimes(1);
  release(session);
  await Promise.all([first, third]);
  expect(start).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "retired goal pause cannot stop a replacement (request already started: %s)",
  async (started) => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const internal = manager as unknown as {
      sessions: Map<string, unknown>;
      handleServerNotification: (context: unknown, notification: unknown) => void;
    };
    internal.sessions.set(context.session.threadId, context);
    const stop = vi.spyOn(manager, "stopSession").mockImplementation(() => {});
    const request = Promise.withResolvers<never>();
    sendRequest.mockReturnValue(request.promise);
    const frame = {
      method: "thread/goal/updated",
      params: { threadId: "thread_1", goal: { status: "active" } },
    };
    if (started) internal.handleServerNotification(context, frame);
    const replacement = { session: { ...context.session } };
    internal.sessions.set(context.session.threadId, replacement);
    if (started) request.reject(new Error("retired writer closed"));
    else internal.handleServerNotification(context, frame);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stop).not.toHaveBeenCalled();
    expect(sendRequest).toHaveBeenCalledTimes(started ? 1 : 0);
    expect(internal.sessions.get(context.session.threadId)).toBe(replacement);
  },
);
