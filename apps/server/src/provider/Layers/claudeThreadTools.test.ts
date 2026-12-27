import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ThreadId } from "@t3tools/contracts";
import { Effect, Exit, Scope } from "effect";
import { expect, it } from "vitest";
import { makeThreadMcpBroker } from "../../mcp/threadMcpTools.ts";
import { evaluateClaudeMandatoryPolicy } from "../claudeMandatoryPolicy.ts";
import { isF5ReadOnlyThreadTool, makeClaudeThreadMcpServer } from "./claudeThreadTools.ts";

it("keeps native thread tools available after a parent turn ends and revokes the runtime owner", async () => {
  const scope = await Effect.runPromise(Scope.make());
  const broker = await Effect.runPromise(makeThreadMcpBroker);
  const threadId = ThreadId.makeUnsafe("native-agent-parent");
  let activeTurnId: string | null = "parent-turn";
  const seen: string[] = [];
  await Effect.runPromise(
    broker
      .register((id) =>
        Effect.sync(() => {
          seen.push(id);
          return { threadId: id, activeTurnId };
        }),
      )
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const server = makeClaudeThreadMcpServer({ broker, threadId, existingServerNames: new Set() });
  const client = new Client({ name: "native-background-agent", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.config.instance.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const invoke = () =>
      client.callTool({ name: "thread_status", arguments: { threadId: "another-thread" } });
    expect((await invoke()).structuredContent).toEqual({ threadId, activeTurnId: "parent-turn" });
    activeTurnId = null;
    const background = await invoke();
    expect(background.isError).not.toBe(true);
    expect(background.structuredContent).toEqual({ threadId, activeTurnId: null });
    expect(seen).toEqual([threadId, threadId]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect((await invoke()).isError).toBe(true);
    expect(seen).toHaveLength(2);
  } finally {
    await Promise.allSettled([
      client.close(),
      server.config.instance.close(),
      Effect.runPromise(Scope.close(scope, Exit.void)),
    ]);
  }
});

it("keeps html_render loaded in Claude's tool search and leaves html_preview deferred", async () => {
  const broker = await Effect.runPromise(makeThreadMcpBroker);
  const server = makeClaudeThreadMcpServer({
    broker,
    threadId: ThreadId.makeUnsafe("always-load"),
    existingServerNames: new Set(),
  });
  const client = new Client({ name: "always-load", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.config.instance.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const tools = (await client.listTools()).tools;
    const alwaysLoad = (name: string) =>
      tools.find((tool) => tool.name === name)?._meta?.["anthropic/alwaysLoad"] === true;
    expect(alwaysLoad("html_render")).toBe(true);
    expect(alwaysLoad("thread_status")).toBe(true);
    expect(alwaysLoad("send_to_user")).toBe(true);
    expect(alwaysLoad("html_preview")).toBe(false);
    expect(tools.find((tool) => tool.name === "html_preview")?.annotations?.readOnlyHint).toBe(
      true,
    );
  } finally {
    await Promise.allSettled([client.close(), server.config.instance.close()]);
  }
});

it("delivers mid-turn Markdown unchanged to the caller's thread", async () => {
  const scope = await Effect.runPromise(Scope.make());
  const broker = await Effect.runPromise(makeThreadMcpBroker);
  const threadId = ThreadId.makeUnsafe("mid-turn-message");
  const seen: unknown[] = [];
  await Effect.runPromise(
    broker
      .register((id, request) =>
        Effect.sync(() => {
          seen.push({ id, request });
          return { message: "Shown to the user." };
        }),
      )
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const server = makeClaudeThreadMcpServer({
    broker,
    threadId,
    existingServerNames: new Set(),
  });
  const client = new Client({ name: "mid-turn-message", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.config.instance.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const message = "  Here is the draft.\n\n**Full text**\n";
    expect(
      (await client.callTool({ name: "send_to_user", arguments: { message } })).isError,
    ).not.toBe(true);
    expect(
      (await client.callTool({ name: "send_to_user", arguments: { message: "  " } })).isError,
    ).toBe(true);
    expect(seen).toEqual([{ id: threadId, request: { name: "send_to_user", message } }]);
  } finally {
    await Promise.allSettled([
      client.close(),
      server.config.instance.close(),
      Effect.runPromise(Scope.close(scope, Exit.void)),
    ]);
  }
});

it("lists only the reading tools on a read-only thread server", async () => {
  const broker = await Effect.runPromise(makeThreadMcpBroker);
  const server = makeClaudeThreadMcpServer({
    broker,
    threadId: ThreadId.makeUnsafe("workflow-stage"),
    existingServerNames: new Set(),
    access: "read-only",
  });
  const client = new Client({ name: "workflow-stage", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.config.instance.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "build_info",
      "ci_logs",
      "pull_request_list",
      "pull_request_read",
      "pull_request_review_guide_read",
      "repository_file_read",
      "thread_read",
    ]);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
  } finally {
    await Promise.allSettled([client.close(), server.config.instance.close()]);
  }
});

it("restricts Claude coordination to the original authenticated SDK session", async () => {
  const broker = await Effect.runPromise(makeThreadMcpBroker);
  const threadId = ThreadId.makeUnsafe("owner");
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(
    broker
      .register((id, request) => Effect.succeed({ id, request }))
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  broker.coordinatorRuns.set(threadId, "owned-run");
  const server = makeClaudeThreadMcpServer({
    broker,
    threadId,
    existingServerNames: new Set(),
    access: "coordinator",
    coordinatorRun: "owned-run",
  });
  const client = new Client({ name: "test-coordinator", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.config.instance.connect(st), client.connect(ct)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("orchestrator_decide");
    expect(names).not.toContain("pull_request_merge");
    const status = () => client.callTool({ name: "orchestrator_status", arguments: {} });
    expect((await status()).structuredContent).toEqual({
      id: threadId,
      request: { name: "orchestrator_status", runId: "owned-run" },
    });
    broker.coordinatorRuns.set(threadId, "other-run");
    expect((await status()).isError).toBe(true);
    const name = "mcp__f5_thread__orchestrator_decide";
    expect(
      isF5ReadOnlyThreadTool(name, { source: "sdk", name: "f5_thread" }, "f5_thread", true),
    ).toBe(true);
    expect(
      isF5ReadOnlyThreadTool(name, { source: "stdio", name: "f5_thread" }, "f5_thread", true),
    ).toBe(false);
    expect(isF5ReadOnlyThreadTool(name, undefined, "f5_thread")).toBe(false);
  } finally {
    await Promise.allSettled([
      client.close(),
      server.config.instance.close(),
      Effect.runPromise(Scope.close(scope, Exit.void)),
    ]);
  }
});
it("recognizes only F5's own read-only thread tools", () => {
  const tool = "mcp__f5_thread__thread_read";
  expect(isF5ReadOnlyThreadTool(tool, undefined, "f5_thread")).toBe(true);
  expect(isF5ReadOnlyThreadTool(tool, { source: "sdk", name: "f5_thread" }, "f5_thread")).toBe(
    true,
  );
  expect(isF5ReadOnlyThreadTool(tool, { source: "stdio", name: "f5_thread" }, "f5_thread")).toBe(
    false,
  );
  expect(isF5ReadOnlyThreadTool(tool, { source: "sdk", name: "other" }, "f5_thread")).toBe(false);
  expect(isF5ReadOnlyThreadTool(tool, undefined, "f5_thread_2")).toBe(false);
  for (const reader of ["pull_request_read", "ci_logs", "repository_file_read"])
    expect(isF5ReadOnlyThreadTool(`mcp__f5_thread__${reader}`, undefined, "f5_thread")).toBe(true);
  for (const writer of ["thread_settle", "pull_request_review", "pull_request_merge", "ci_rerun"])
    expect(isF5ReadOnlyThreadTool(`mcp__f5_thread__${writer}`, undefined, "f5_thread")).toBe(false);

  // The workflow permission path allows F5's thread_read and denies an impersonator.
  const policy = {
    workflowExecutionProfile: "unattended-readonly" as const,
    allowReadOnlyMcpTool: (name: string, mcpServer?: { source: string; name: string }) =>
      isF5ReadOnlyThreadTool(name, mcpServer, "f5_thread"),
  };
  expect(
    evaluateClaudeMandatoryPolicy(policy, tool, { source: "sdk", name: "f5_thread" }),
  ).toBeUndefined();
  expect(
    evaluateClaudeMandatoryPolicy(policy, tool, { source: "stdio", name: "f5_thread" }),
  ).toContain("not permitted");
});
