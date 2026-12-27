import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { THEME_TOKEN_NAMES } from "@t3tools/shared/themeTokens";
import { Effect, Exit, Scope } from "effect";
import { makePreviewAutomationBroker, PreviewAutomationBroker } from "./PreviewAutomationBroker.ts";
import { makePreviewMcpHttpServer } from "./PreviewMcpHttpServer.ts";
import {
  callThreadTool,
  makeThreadMcpBroker,
  THREAD_READ_RESULT_MAX_BYTES,
  THREAD_TOOL_DEFINITIONS,
  ThreadMcpBroker,
  threadToolInputJsonSchema,
  threadToolDefinitions,
} from "./threadMcpTools.ts";

const mcpSessions = new Map<string, string>();

/** Posts one JSON-RPC message on the endpoint's MCP connection, opened on first use. */
async function postMcp(url: string, credential: string, message: unknown): Promise<Response> {
  const headers = { authorization: `Bearer ${credential}`, "content-type": "application/json" };
  const key = `${url} ${credential}`;
  let session = mcpSessions.get(key);
  if (!session) {
    const init = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    await init.arrayBuffer();
    session = init.headers.get("mcp-session-id") ?? undefined;
    if (session) mcpSessions.set(key, session);
  }
  return fetch(url, {
    method: "POST",
    headers: { ...headers, ...(session ? { "mcp-session-id": session } : {}) },
    body: JSON.stringify(message),
  });
}

it("tells agents to leave a rendered page on the thread's own background", () => {
  const description =
    THREAD_TOOL_DEFINITIONS.find((tool) => tool.name === "html_render")?.description ?? "";
  assert.include(
    description,
    "Leave html, body and the outermost element without a background, card or side padding",
  );
  assert.include(description, "16px of padding");
});

it.effect(
  "binds calls to the transport thread, validates inputs and retires runtime ownership",
  () =>
    Effect.gen(function* () {
      const broker = yield* makeThreadMcpBroker;
      const owner = yield* Scope.make();
      const threadId = ThreadId.makeUnsafe("own-thread");
      const seen: unknown[] = [];
      yield* broker
        .register((id, request) =>
          Effect.sync(() => {
            seen.push([id, request]);
            return { threadId: id };
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, owner));
      const context = { broker, threadId };
      const valid = yield* Effect.promise(() =>
        callThreadTool(context, "thread_status", { threadId: "someone-else" }),
      );
      assert.isUndefined(valid.isError);
      assert.deepStrictEqual(seen, [[threadId, { name: "thread_status" }]]);
      const invalid = yield* Effect.promise(() =>
        callThreadTool(context, "pull_request_review_guide_write", { pr: "x".repeat(2049) }),
      );
      assert.isTrue(invalid.isError);
      assert.lengthOf(seen, 1);
      yield* Scope.close(owner, Exit.void);
      assert.isTrue(
        (yield* Effect.promise(() => callThreadTool(context, "thread_status", {}))).isError,
      );
      assert.lengthOf(seen, 1);
    }),
);

it.effect("never sends raw provider defects through the catalog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeThreadMcpBroker;
      yield* broker.register(() => Effect.die("secret-token"));
      const result = yield* Effect.promise(() =>
        callThreadTool({ broker, threadId: ThreadId.makeUnsafe("t") }, "thread_status", {}),
      );
      assert.isTrue(result.isError);
      assert.isFalse(JSON.stringify(result).includes("secret-token"));
    }),
  ),
);

it.effect("validates PR and CI tool arguments and keeps writes out of read-only turns", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeThreadMcpBroker;
      const seen: unknown[] = [];
      yield* broker.register((id, request) =>
        Effect.sync(() => {
          seen.push([id, request]);
          return { ok: true };
        }),
      );
      const threadId = ThreadId.makeUnsafe("pr-tools");
      const context = { broker, threadId };
      const read = yield* Effect.promise(() => callThreadTool(context, "ci_logs", { number: 42 }));
      assert.isUndefined(read.isError);
      assert.deepStrictEqual(seen, [
        [
          threadId,
          {
            name: "forge_pull_request",
            request: { name: "ci_logs", input: { number: 42 } },
          },
        ],
      ]);
      const invalid = yield* Effect.promise(() =>
        callThreadTool(context, "pull_request_merge", { number: 42 }),
      );
      assert.isTrue(invalid.isError);
      const refused = yield* Effect.promise(() =>
        callThreadTool({ ...context, access: "read-only" }, "ci_rerun", { number: 42 }),
      );
      assert.isTrue(refused.isError);
      assert.lengthOf(seen, 1);
    }),
  ),
);

it.effect(
  "keeps HTTP thread credentials separate from preview credentials and revokes them on disposal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeThreadMcpBroker;
        const seen: string[] = [];
        yield* broker.register((id) =>
          Effect.sync(() => {
            seen.push(id);
            return { threadId: id };
          }),
        );
        const server = yield* makePreviewMcpHttpServer.pipe(
          Effect.provideService(PreviewAutomationBroker, makePreviewAutomationBroker()),
          Effect.provideService(ThreadMcpBroker, broker),
        );
        const threadId = ThreadId.makeUnsafe("thread-tools-http");
        const thread = server.createSessionConfig({ threadId, catalog: "thread" });
        const preview = server.createSessionConfig({ threadId });
        const token = Object.values(thread.env)[0]!;
        const invoke = (url: string, credential: string, method: string) =>
          Effect.promise(async () => {
            const response = await postMcp(url, credential, {
              jsonrpc: "2.0",
              id: 1,
              method,
              params: { name: "thread_status", arguments: { threadId: "spoof" } },
            });
            return {
              status: response.status,
              body: (await response.json()) as { result?: { tools?: Array<{ name: string }> } },
            };
          });
        const url = server.getUrl("thread");
        assert.equal(
          (yield* invoke(url, Object.values(preview.env)[0]!, "tools/list")).status,
          401,
        );
        assert.equal((yield* invoke(server.getUrl(), token, "tools/list")).status, 401);
        const tools = yield* invoke(url, token, "tools/list");
        assert.deepStrictEqual(
          tools.body.result?.tools?.map((tool) => tool.name),
          [
            "link_pull_requests",
            "unlink_pull_requests",
            "pull_request_read",
            "pull_request_list",
            "pull_request_create",
            "pull_request_update",
            "pull_request_respond",
            "pull_request_review",
            "pull_request_ready",
            "pull_request_merge",
            "ci_logs",
            "repository_file_read",
            "ci_rerun",
            "theme_read",
            "theme_set",
            "image_publish",
            "thread_read",
            "thread_settle",
            "thread_status",
            "build_info",
            "pull_request_review_guide_read",
            "pull_request_review_guide_write",
            "watch_pull_request",
            "unwatch_pull_request",
            "html_render",
            "html_preview",
          ],
        );
        assert.equal((yield* invoke(url, token, "tools/call")).status, 200);
        assert.deepStrictEqual(seen, [threadId]);
        thread.dispose();
        preview.dispose();
        assert.equal((yield* invoke(url, token, "tools/call")).status, 401);
      }),
    ),
);

it("guides agents to chart data, follow the theme and leave the page unannounced", () => {
  const render = THREAD_TOOL_DEFINITIONS.find((tool) => tool.name === "html_render")!;
  const preview = THREAD_TOOL_DEFINITIONS.find((tool) => tool.name === "html_preview")!;
  assert.isTrue(render.alwaysLoad);
  assert.include(
    render.description,
    "Show data trends and comparisons with html_render unless text only or an exportable image was requested.",
  );
  assert.include(render.description, "Do not restate the page.");
  assert.include(render.description, "height cap 20000px");
  for (const token of THEME_TOKEN_NAMES) assert.include(render.description, "--" + token);
  for (const variable of ["--chart-1", "--chart-6", "--radius", "--font-sans", "--font-mono"])
    assert.include(render.description, variable);
  assert.deepStrictEqual(preview.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.isFalse(preview.alwaysLoad);
  for (const tool of [render, preview]) {
    const schema = threadToolInputJsonSchema(tool) as {
      properties: { html: { minLength?: number } };
    };
    assert.equal(schema.properties.html.minLength, 1);
  }
  const height = (
    threadToolInputJsonSchema(render) as {
      properties: { height: { maximum?: number; description?: string } };
    }
  ).properties.height;
  assert.equal(height.maximum, 100_000);
  assert.include(height.description, "Pass contentHeight from html_preview");
});
const READ_ONLY_CATALOG = [
  "pull_request_read",
  "pull_request_list",
  "ci_logs",
  "repository_file_read",
  "thread_read",
  "build_info",
  "pull_request_review_guide_read",
];
it("lists only the reading tools in the read-only catalog", () => {
  const tools = threadToolDefinitions("read-only");
  assert.deepStrictEqual(
    tools.map((tool) => tool.name),
    READ_ONLY_CATALOG,
  );
  for (const tool of tools) assert.isTrue(tool.annotations.readOnlyHint, tool.name);
  assert.deepStrictEqual(threadToolDefinitions("full", true), THREAD_TOOL_DEFINITIONS);
  assert.isFalse(threadToolDefinitions("full").some((tool) => tool.name === "send_to_user"));
});

it.effect(
  "decodes thread_read, rejects mixed modes and refuses writes under read-only access",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeThreadMcpBroker;
        const seen: unknown[] = [];
        yield* broker.register((_id, request) =>
          Effect.sync(() => {
            seen.push(request);
            return { ok: true, echoed: request.name };
          }),
        );
        const context = {
          broker,
          threadId: ThreadId.makeUnsafe("caller"),
          access: "read-only" as const,
        };
        const read = yield* Effect.promise(() =>
          callThreadTool(context, "thread_read", { threadId: "source-1", limit: 5 }),
        );
        assert.isUndefined(read.isError);
        assert.isUndefined(read.structuredContent);
        assert.lengthOf(read.content, 1);
        assert.deepStrictEqual(JSON.parse((read.content[0] as { text: string }).text), {
          ok: true,
          echoed: "thread_read",
        });
        for (const args of [
          { threadId: "source 1" },
          { threadId: "source-1", limit: 0 },
          { threadId: "source-1", item: { kind: "message", id: "m", offset: -1 } },
          { threadId: "source-1", before: "c", item: { kind: "plan", id: "p" } },
          { threadId: "source-1", limit: 2, item: { kind: "plan", id: "p" } },
        ]) {
          assert.isTrue(
            (yield* Effect.promise(() => callThreadTool(context, "thread_read", args))).isError,
          );
        }
        assert.isTrue(
          (yield* Effect.promise(() => callThreadTool(context, "thread_settle", {}))).isError,
        );
        assert.lengthOf(seen, 1);
        const oversized = yield* Effect.promise(() =>
          callThreadTool(context, "thread_read", { threadId: "source-1", limit: 500 }),
        );
        assert.isUndefined(oversized.isError);
        assert.deepStrictEqual(seen[1], {
          name: "thread_read",
          input: { threadId: "source-1", limit: 50 },
        });
      }),
    ),
);

it.effect("refuses a thread_read result over the byte cap instead of truncating JSON", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeThreadMcpBroker;
      yield* broker.register(() =>
        Effect.succeed({ ok: true, text: "x".repeat(THREAD_READ_RESULT_MAX_BYTES) }),
      );
      const result = yield* Effect.promise(() =>
        callThreadTool({ broker, threadId: ThreadId.makeUnsafe("t") }, "thread_read", {
          threadId: "s",
        }),
      );
      assert.isTrue(result.isError);
    }),
  ),
);

it.effect("serves a read-only HTTP thread session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeThreadMcpBroker;
      const seen: string[] = [];
      yield* broker.register((_id, request) =>
        Effect.sync(() => {
          seen.push(request.name);
          return { ok: true };
        }),
      );
      const server = yield* makePreviewMcpHttpServer.pipe(
        Effect.provideService(PreviewAutomationBroker, makePreviewAutomationBroker()),
        Effect.provideService(ThreadMcpBroker, broker),
      );
      const session = server.createSessionConfig({
        threadId: ThreadId.makeUnsafe("workflow-stage"),
        catalog: "thread",
        threadAccess: "read-only",
      });
      const token = Object.values(session.env)[0]!;
      const invoke = (method: string, params?: unknown) =>
        Effect.promise(async () => {
          const response = await postMcp(server.getUrl("thread"), token, {
            jsonrpc: "2.0",
            id: 1,
            method,
            ...(params === undefined ? {} : { params }),
          });
          return (await response.json()) as {
            result?: { tools?: Array<{ name: string }>; isError?: boolean };
          };
        });
      assert.deepStrictEqual(
        (yield* invoke("tools/list")).result?.tools?.map((tool) => tool.name),
        READ_ONLY_CATALOG,
      );
      assert.isTrue(
        (yield* invoke("tools/call", { name: "thread_settle", arguments: {} })).result?.isError,
      );
      for (const writer of ["pull_request_merge", "pull_request_respond", "ci_rerun"])
        assert.isTrue(
          (yield* invoke("tools/call", { name: writer, arguments: { number: 1 } })).result?.isError,
          writer,
        );
      const read = yield* invoke("tools/call", {
        name: "thread_read",
        arguments: { threadId: "source-1" },
      });
      assert.notEqual(read.result?.isError, true);
      assert.deepStrictEqual(seen, ["thread_read"]);
      session.dispose();
      const owner = ThreadId.makeUnsafe("coordinator");
      broker.coordinatorRuns.set(owner, "run");
      const scoped = server.createSessionConfig({
        threadId: owner,
        catalog: "thread",
        threadAccess: "read-only",
      });
      const call = async (method: string, params?: unknown) => {
        const response = await postMcp(server.getUrl("thread"), Object.values(scoped.env)[0]!, {
          jsonrpc: "2.0",
          id: 1,
          method,
          ...(params ? { params } : {}),
        });
        const body = (await response.json()) as {
          result: { tools?: Array<{ name: string }>; isError?: boolean };
        };
        return body.result;
      };
      const names = () =>
        Effect.promise(async () => (await call("tools/list")).tools?.map((t) => t.name) ?? []);
      assert.include(yield* names(), "orchestrator_decide");
      assert.notInclude(yield* names(), "pull_request_merge");
      const inspect = () =>
        Effect.promise(() => call("tools/call", { name: "orchestrator_status", arguments: {} }));
      assert.notEqual((yield* inspect()).isError, true);
      broker.coordinatorRuns.delete(owner);
      assert.deepStrictEqual(yield* names(), READ_ONLY_CATALOG);
      assert.isTrue((yield* inspect()).isError);
      assert.deepStrictEqual(seen, ["thread_read", "orchestrator_status"]);
      scoped.dispose();
    }),
  ),
);
