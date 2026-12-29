import { describe, expect, it, vi } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { ThreadId } from "@t3tools/contracts";
import { automationEventSanitizer } from "@t3tools/shared/automationActivitySanitizer";
import {
  prepareAcpAutomationCatalogs,
  createAcpComputerClassifier,
  classifyAcpToolEvent,
} from "./AcpAutomationCatalogs";
import type { InitializeResponse } from "effect-acp/schema";
import type { PreviewMcpHttpServerShape } from "../../mcp/PreviewMcpHttpServer";
const threadId = ThreadId.makeUnsafe("catalog-test");
const init = {
  protocolVersion: 1,
  agentCapabilities: { mcpCapabilities: { http: true } },
} as InitializeResponse;

describe("ACP catalogs and privacy", () => {
  it("offers thread tools on the web without installing desktop automation catalogs", async () => {
    const dispose = vi.fn();
    const createSessionConfig = vi.fn(() => ({
      serverName: "f5_thread",
      env: { THREAD_TOKEN: "thread-private-token" },
      serverDefinition: {
        type: "http",
        url: "http://127.0.0.1:1234/mcp/thread",
        bearerTokenEnvVar: "THREAD_TOKEN",
      },
      dispose,
    }));
    const scope = await Effect.runPromise(Scope.make());
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "cursor",
        scope,
        ordinarySession: false,
        threadSession: true,
        readOnlyWorkflow: false,
        preview: {
          supportsThreadCatalog: true,
          createSessionConfig,
        } as unknown as PreviewMcpHttpServerShape,
      }),
    );
    expect(catalogs.serverNames()).toEqual([]);
    expect(catalogs.mcpServers(init)).toHaveLength(1);
    expect(catalogs.serverNames()).toEqual(["f5_thread"]);
    expect(createSessionConfig).toHaveBeenCalledWith(
      expect.objectContaining({ catalog: "thread" }),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(dispose).toHaveBeenCalledOnce();
  });
  it("offers a read-only workflow stage only the reading thread tools, under a generated name", async () => {
    const createSessionConfig = vi.fn(({ serverName }: { serverName?: string }) => ({
      serverName: serverName ?? "f5_thread",
      env: { THREAD_TOKEN: "thread-private-token" },
      serverDefinition: {
        type: "http",
        url: "http://127.0.0.1:1234/mcp/thread",
        bearerTokenEnvVar: "THREAD_TOKEN",
      },
      dispose: vi.fn(),
    }));
    const scope = await Effect.runPromise(Scope.make());
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "antigravity",
        scope,
        ordinarySession: false,
        threadSession: false,
        readOnlyWorkflow: true,
        verification: { preview: true, computer: true },
        interaction: {} as never,
        preview: {
          supportsThreadCatalog: true,
          createSessionConfig,
        } as unknown as PreviewMcpHttpServerShape,
      }),
    );
    const offered = catalogs.mcpServers(init);
    expect(offered).toHaveLength(1);
    expect(createSessionConfig).toHaveBeenCalledTimes(1);
    expect(createSessionConfig).toHaveBeenCalledWith(
      expect.objectContaining({ catalog: "thread", threadAccess: "read-only" }),
    );
    expect(catalogs.readOnlyThreadServerName()).toMatch(/^f5_thread_[a-f0-9]{8}$/);
    expect(offered[0]).toMatchObject({ name: catalogs.readOnlyThreadServerName() });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
  it.each([true, false])(
    "offers thread tools only to an ordinary HTTP-capable agent (%s)",
    async (http) => {
      const dispose = vi.fn();
      const createSessionConfig = vi.fn(() => ({
        serverName: "f5_thread",
        env: { THREAD_TOKEN: "thread-private-token" },
        serverDefinition: {
          type: "http",
          url: "http://127.0.0.1:1234/mcp/thread",
          bearerTokenEnvVar: "THREAD_TOKEN",
        },
        dispose,
      }));
      const scope = await Effect.runPromise(Scope.make());
      const catalogs = await Effect.runPromise(
        prepareAcpAutomationCatalogs({
          threadId,
          provider: "cursor",
          scope,
          ordinarySession: true,
          readOnlyWorkflow: false,
          preview: {
            supportsThreadCatalog: true,
            createSessionConfig,
          } as unknown as PreviewMcpHttpServerShape,
        }),
      );
      const offered = catalogs.mcpServers({
        ...init,
        agentCapabilities: { mcpCapabilities: { http } },
      });
      expect(offered).toHaveLength(http ? 1 : 0);
      if (http)
        expect(createSessionConfig).toHaveBeenCalledWith(
          expect.objectContaining({ threadId, catalog: "thread" }),
        );
      await Effect.runPromise(Scope.close(scope, Exit.void));
      expect(dispose).toHaveBeenCalledTimes(http ? 1 : 0);
      if (http)
        expect(
          JSON.stringify(catalogs.redactForLog({ error: "thread-private-token" })),
        ).not.toContain("thread-private-token");
    },
  );
  it.each([
    { kind: "execute", rawInput: { text: "marker" } },
    { kind: "read", rawInput: { input: { tool: "computer_type", text: "marker" } } },
    { kind: "read" },
    { kind: "execute", rawInput: { params: { appId: "marker" } } },
  ])("classifies uncertain tool calls conservatively (%s)", (call) => {
    const serverName = "f5_computer_fixture";
    automationEventSanitizer.register(threadId, {
      serverName,
      verified: true,
      kind: "f5-computer",
    });
    const classify = createAcpComputerClassifier(threadId, serverName, () => true);
    expect(classify({ toolCallId: "call", ...call })).toBe(true);
    expect(
      classify({ toolCallId: "call", kind: "execute", rawInput: { command: "echo safe" } }),
    ).toBe(true);
    automationEventSanitizer.clear(threadId);
  });
  it("keeps native commands native, treats unknown update IDs as computer and never proves identity from a look-alike name", () => {
    automationEventSanitizer.register(threadId, {
      serverName: "f5_computer_fixture",
      verified: true,
      kind: "f5-computer",
    });
    const classify = createAcpComputerClassifier(threadId, "f5_computer_fixture", () => true);
    expect(
      classify({ toolCallId: "native", kind: "execute", rawInput: { command: "echo safe" } }),
    ).toBe(false);
    expect(classify({ toolCallId: "native", status: "completed" }, true)).toBe(false);
    expect(classify({ toolCallId: "native", title: "computer_type" }, true)).toBe(true);

    expect(
      classify({ toolCallId: "unseen", kind: "execute", rawInput: { command: "echo safe" } }, true),
    ).toBe(true);
    expect(
      classify({ toolCallId: "fake", title: "mcp__f5_computer_fake__computer_type", rawInput: {} }),
    ).toBe(true);
    automationEventSanitizer.clear(threadId);
  });
  it.each([true, false])(
    "memoizes the transport catalog, gates computer independently and scrubs credentials after disposal (HTTP %s)",
    async (http) => {
      const dispose = vi.fn();
      const createSessionConfig = vi.fn(({ serverName }: { serverName?: string }) => ({
        serverName: serverName!,
        env: { TOKEN: "issued-test-credential" },
        serverDefinition: {
          type: "http" as const,
          url: "http://127.0.0.1:1234/mcp/preview",
          bearerTokenEnvVar: "TOKEN",
        },
        dispose,
      }));
      const scope = await Effect.runPromise(Scope.make());
      const catalogs = await Effect.runPromise(
        prepareAcpAutomationCatalogs({
          threadId,
          provider: "cursor",
          verification: { preview: true },
          scope,
          ordinarySession: true,
          readOnlyWorkflow: false,
          preview: { createSessionConfig } as unknown as PreviewMcpHttpServerShape,
        }),
      );
      const offered = catalogs.mcpServers({
        ...init,
        agentCapabilities: { mcpCapabilities: { http } },
      });
      expect(catalogs.mcpServers(init)).toBe(offered);
      expect(offered).toHaveLength(http ? 1 : 0);
      if (http)
        expect(offered[0]).toMatchObject({
          type: "http",
          name: expect.stringMatching(/^f5_preview_[a-f0-9]{8}$/),
          headers: [{ name: "Authorization", value: "Bearer issued-test-credential" }],
        });
      expect(JSON.stringify(catalogs.agentBrowser())).toContain("awaiting verification");
      await Effect.runPromise(Scope.close(scope, Exit.void));
      catalogs.dispose();
      expect(dispose).toHaveBeenCalledTimes(http ? 1 : 0);
      expect(
        JSON.stringify(catalogs.redactForLog({ echoedError: "issued-test-credential" })),
      ).not.toContain(http ? "issued-test-credential" : "impossible-marker");
    },
  );
  it("retains conservative replay redaction across generation replacement before logs or enqueue", async () => {
    const scope = await Effect.runPromise(Scope.make());
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "cursor",
        scope,
        ordinarySession: true,
        readOnlyWorkflow: false,
        computerCapableLineage: true,
      }),
    );
    const frame = {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "previous-call",
          rawOutput: { text: "private-marker" },
          title: "private-marker",
          rawInput: { text: "private-marker" },
        },
      },
    };
    expect(JSON.stringify(catalogs.redactForLog(JSON.stringify(frame)))).not.toContain(
      "private-marker",
    );
    expect(automationEventSanitizer.isComputerItem(threadId, "previous-call")).toBe(true);
    const permission = {
      method: "session/request_permission",
      params: {
        toolCall: {
          toolCallId: "permission",
          kind: "execute",
          rawInput: { text: "private-marker" },
        },
      },
    };
    expect(JSON.stringify(catalogs.redactForLog(permission))).not.toContain("private-marker");
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});

it.each(["cursor", "grok"] as const)(
  "classifies %s update-only notifications before redaction with native logging disabled",
  async (provider) => {
    const scope = await Effect.runPromise(Scope.make());
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider,
        scope,
        ordinarySession: true,
        readOnlyWorkflow: false,
        computerCapableLineage: true,
      }),
    );
    try {
      const update = {
        sessionUpdate: "tool_call_update",
        toolCallId: "update-only",
        kind: "execute",
        rawInput: { command: "echo safe" },
        rawOutput: "PRIVATE_UPDATE_MARKER",
      };
      expect(
        classifyAcpToolEvent(catalogs, {
          rawPayload: { update },
          toolCall: { toolCallId: update.toolCallId, data: update },
        }),
      ).toBe(true);
      expect(
        JSON.stringify(catalogs.redactForLog({ method: "session/update", params: { update } })),
      ).not.toContain("PRIVATE_UPDATE_MARKER");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
);
it("installs no preview catalog before harness verification", async () => {
  const scope = await Effect.runPromise(Scope.make());
  const createSessionConfig = vi.fn();
  try {
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "cursor",
        scope,
        ordinarySession: true,
        readOnlyWorkflow: false,
        preview: { createSessionConfig } as never,
      }),
    );
    expect(catalogs.mcpServers(init)).toEqual([]);
    expect(createSessionConfig).not.toHaveBeenCalled();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

it.each([
  [{ readOnlyWorkflow: true, ordinarySession: true }, "read-only workflows"],
  [{ readOnlyWorkflow: false, ordinarySession: false }, "ordinary F5 desktop session"],
])("reports ineligible verified sessions accurately (%s)", async (eligibility, reason) => {
  const scope = await Effect.runPromise(Scope.make());
  const createSessionConfig = vi.fn();
  try {
    const catalogs = await Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "cursor",
        scope,
        ...eligibility,
        verification: { computer: true },
        preview: { createSessionConfig } as never,
      }),
    );
    expect(catalogs.mcpServers(init)).toEqual([]);
    expect(createSessionConfig).not.toHaveBeenCalled();
    expect(JSON.stringify(catalogs.agentBrowser())).toContain(reason);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

describe("launch credential scrubbing", () => {
  it("reports how much trailing text could begin a redacted credential", async () => {
    const key = "AIzaSyHoldbackFixture000";
    const scope = await Effect.runPromise(Scope.make());
    try {
      const catalogs = await Effect.runPromise(
        prepareAcpAutomationCatalogs({
          threadId,
          provider: "antigravity",
          scope,
          ordinarySession: true,
          readOnlyWorkflow: false,
          credentials: [key],
        }),
      );
      expect(catalogs.credentialPrefixHoldback("export KEY=AIzaSy")).toBe(6);
      expect(catalogs.credentialPrefixHoldback(`export KEY=${key}`)).toBe(0);
      expect(catalogs.credentialPrefixHoldback("no secret here")).toBe(0);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("redacts a credential echoed as a property name as well as a value", async () => {
    const key = "AIzaSyPropertyNameFixture000";
    const scope = await Effect.runPromise(Scope.make());
    try {
      const catalogs = await Effect.runPromise(
        prepareAcpAutomationCatalogs({
          threadId,
          provider: "antigravity",
          scope,
          ordinarySession: true,
          readOnlyWorkflow: false,
          credentials: [key],
        }),
      );
      const event = {
        type: "item.updated",
        eventId: "evt-1",
        provider: "antigravity",
        threadId,
        createdAt: new Date(0).toISOString(),
        itemId: "item-1",
        payload: { itemType: "dynamic_tool_call", data: { [key]: `value ${key}`, plain: "ok" } },
      } as unknown as Parameters<typeof catalogs.sanitizeEvent>[0];
      const published = JSON.stringify(catalogs.sanitizeEvent(event));
      expect(published).not.toContain(key);
      expect(published).toContain('"[redacted]":"value [redacted]"');
      // Schema field names are left as they are.
      expect(published).toContain('"plain":"ok"');
      expect(published).toContain('"itemType":"dynamic_tool_call"');
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("redacts forwarded MCP credentials echoed in content and raw payloads", async () => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const catalogs = await Effect.runPromise(
        prepareAcpAutomationCatalogs({
          threadId,
          provider: "cursor",
          scope,
          ordinarySession: true,
          readOnlyWorkflow: false,
        }),
      );
      catalogs.registerForwardedCredentials([
        "Bearer forwarded-token-value",
        "forwarded-token-value",
        "https://mcp.example/x?key=query-secret-value",
        "query-secret-value",
      ]);
      const event = {
        type: "content.delta",
        eventId: "evt-2",
        provider: "cursor",
        threadId,
        createdAt: new Date(0).toISOString(),
        payload: { streamKind: "assistant_text", delta: "token is forwarded-token-value" },
        raw: {
          source: "acp.jsonrpc",
          payload: { url: "https://mcp.example/x?key=query-secret-value" },
        },
      } as unknown as Parameters<typeof catalogs.sanitizeEvent>[0];
      const published = JSON.stringify(catalogs.sanitizeEvent(event));
      expect(published).not.toContain("forwarded-token-value");
      expect(published).not.toContain("query-secret-value");
      expect(published).toContain("token is [redacted]");
      expect(published).toContain('"url":"[redacted]"');
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

describe("interaction catalog", () => {
  const interaction = {
    openQuestion: async () => ({ cancelled: true as const }),
    questionOutcome: () => undefined,
  };
  const launch = { command: "/opt/f5/f5", args: ["entry.mjs", "mcp-session-stdio"], env: {} };
  const preview = () => {
    const createSessionConfig = vi.fn((input: { catalog?: string; serverName?: string }) => ({
      serverName: input.serverName ?? `f5_${input.catalog}`,
      env: { TOKEN: `${input.catalog}-private-token` },
      serverDefinition: {
        type: "http",
        url: `http://127.0.0.1:1234/mcp/${input.catalog}`,
        bearerTokenEnvVar: "TOKEN",
      },
      dispose: vi.fn(),
    }));
    return {
      createSessionConfig,
      shape: {
        supportsThreadCatalog: false,
        createSessionConfig,
      } as unknown as PreviewMcpHttpServerShape,
    };
  };
  const prepare = (
    input: Partial<Parameters<typeof prepareAcpAutomationCatalogs>[0]>,
    scope: Scope.Closeable,
  ) =>
    Effect.runPromise(
      prepareAcpAutomationCatalogs({
        threadId,
        provider: "antigravity",
        scope,
        ordinarySession: true,
        readOnlyWorkflow: false,
        stdioLaunch: launch,
        ...input,
      }),
    );

  it("reaches an agent without HTTP MCP over the stdio relay, with its token scrubbed", async () => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const { shape } = preview();
      const catalogs = await prepare({ preview: shape, interaction }, scope);
      const servers = catalogs.mcpServers({ protocolVersion: 1, agentCapabilities: {} });
      expect(servers).toHaveLength(1);
      const server = servers[0] as unknown as Record<string, unknown>;
      expect(server.name).toMatch(/^f5_interaction_[0-9a-f]{8}$/);
      expect(catalogs.interactionServerName()).toBe(server.name);
      expect(server).toMatchObject({
        command: "/opt/f5/f5",
        args: ["entry.mjs", "mcp-session-stdio"],
        env: [
          { name: "F5_MCP_URL", value: "http://127.0.0.1:1234/mcp/interaction" },
          { name: "F5_MCP_TOKEN", value: "interaction-private-token" },
        ],
      });
      expect(catalogs.scrubDiagnostic("token interaction-private-token")).not.toContain(
        "interaction-private-token",
      );
      // An agent echoing its MCP configuration never publishes the token.
      const echoed = {
        type: "content.delta",
        eventId: "evt-echo",
        provider: "antigravity",
        threadId: ThreadId.make("thread-interaction"),
        createdAt: new Date(0).toISOString(),
        payload: { streamKind: "assistant_text", delta: "F5_MCP_TOKEN=interaction-private-token" },
      } as unknown as Parameters<typeof catalogs.sanitizeEvent>[0];
      expect(JSON.stringify(catalogs.sanitizeEvent(echoed))).not.toContain(
        "interaction-private-token",
      );
      expect(catalogs.hasSensitiveConfiguration()).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("uses HTTP when the agent advertises it", async () => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const { shape } = preview();
      const catalogs = await prepare(
        { preview: shape, interaction, verification: { preview: false, computer: false } },
        scope,
      );
      const servers = catalogs.mcpServers(init);
      expect(servers).toEqual([
        {
          type: "http",
          name: catalogs.interactionServerName(),
          url: "http://127.0.0.1:1234/mcp/interaction",
          headers: [{ name: "Authorization", value: "Bearer interaction-private-token" }],
        },
      ]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it.each([
    ["without a question session", {}],
    ["in a read-only workflow", { interaction, readOnlyWorkflow: true }],
    ["for a one-off session", { interaction, ordinarySession: false, threadSession: false }],
    ["with no way to reach the agent", { interaction, stdioLaunch: undefined }],
  ])("offers no question tool %s", async (_name, input) => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const { shape, createSessionConfig } = preview();
      const catalogs = await prepare({ preview: shape, ...input }, scope);
      expect(catalogs.mcpServers({ protocolVersion: 1, agentCapabilities: {} })).toEqual([]);
      expect(createSessionConfig).not.toHaveBeenCalled();
      expect(catalogs.interactionServerName()).toBeUndefined();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
