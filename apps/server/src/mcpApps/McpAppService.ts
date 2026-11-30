import {
  formatHtmlRenderContextEntry,
  formatMcpAppContextEntry,
  livePageFilter,
  MAX_MCP_APP_CONTEXT_BYTES,
} from "./McpAppContext.ts";
import { createHash } from "node:crypto";
import { stringifyWithinBytes } from "@t3tools/shared/boundedJson";
import {
  HTML_RENDER_MAX_STATE_BYTES,
  type HtmlRenderUpdateModelContextInput,
  type McpAppApproveToolCallInput,
  type McpAppCallToolInput,
  type McpAppEnsureSessionInput,
  type McpAppReadResourceInput,
  type McpAppToolInfoInput,
  type McpAppToolInfo,
  type McpAppUpdateModelContextInput,
} from "@t3tools/contracts";
import {
  MCP_APP_MAX_TOOL_RESULT_BYTES,
  MCP_APP_PROVIDERS,
  mcpAppReferenceProvider,
  readMcpAppReference,
  readMcpAppToolResult,
  findMcpAppToolPolicy,
} from "@t3tools/shared/mcpApp";
import { Data, Effect, Exit, Layer, Option, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { McpHub, type McpHubSessionServer } from "../mcp/hub/McpHub.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProviderServiceError } from "../provider/Errors.ts";
import type { ProviderMcpApps } from "../provider/Services/ProviderAdapter.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const APPROVAL_TOKEN_TTL_MS = 60_000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
/** Approved calls one thread may have waiting; each needed the user's Allow. */
const MAX_PENDING_APPROVALS_PER_THREAD = 16;
const MAX_ALLOWANCES = 1000;
/** Larger results are not kept: a replay says the call ran but returns no result. */
/** A receipt still `running` after this long belongs to a call whose outcome is unknown. */
const RECEIPT_RUNNING_STALE_MS = 10 * 60 * 1000;
/** Interactive pages share the app state budget, but may use at most half of it. */
const MAX_HTML_RENDER_CONTEXT_BYTES = Math.floor(MAX_MCP_APP_CONTEXT_BYTES / 2);
const PAGE_STATE_TOO_LARGE = `A page's state can be at most ${HTML_RENDER_MAX_STATE_BYTES / 1024} KiB.`;
interface ApprovalGrant {
  readonly threadId: string;
  readonly attachmentId: string;
  readonly tool: string;
  readonly sessionIdentity: string;
  readonly argumentsHash: string;
  readonly expiresAt: number;
}
/** Canonical JSON (sorted keys), so the same arguments hash the same however they were built. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .toSorted()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const hashArguments = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

export class McpAppError extends Data.TaggedError("McpAppError")<{ readonly message: string }> {}
const failure = () =>
  new McpAppError({
    message:
      "The MCP app request could not complete. Check the live session before retrying; tool calls are never retried automatically.",
  });
const encode = (value: unknown, maxBytes: number) =>
  Effect.try({
    try: () => {
      const json = stringifyWithinBytes(value, maxBytes);
      if (json === undefined) throw new Error("MCP app size limit");
      return json;
    },
    catch: () => new McpAppError({ message: "This MCP app request exceeds its size limit." }),
  });
/**
 * MCP App routes on a hub server. The session identity comes from the provider plus
 * the endpoint's binding, so an Apply that re-binds the endpoint invalidates approvals
 * reviewed against the previous connection.
 */
const hubMcpApps = (
  server: McpHubSessionServer,
  apps: ProviderMcpApps<ProviderServiceError>,
): ProviderMcpApps<ProviderServiceError | McpAppError> => ({
  identity: (threadId) =>
    apps.identity(threadId).pipe(Effect.map((identity) => `${identity}|hub:${server.binding}`)),
  listTools: () => Effect.tryPromise({ try: () => server.appListTools(), catch: failure }),
  callTool: ({ tool, arguments: args, sessionIdentity }) =>
    // Re-checked at dispatch: nothing may re-bind between the identity check and the call.
    sessionIdentity.endsWith(`|hub:${server.binding}`)
      ? Effect.tryPromise({
          try: (signal) => server.appCallTool(tool, args, signal),
          catch: failure,
        })
      : Effect.fail(
          new McpAppError({ message: "The app session changed. Review the tool call again." }),
        ),
  readResource: ({ uri }) =>
    Effect.tryPromise({
      try: (signal) => {
        if (!uri.startsWith("ui://") || uri.length > 4096)
          throw new Error("Invalid MCP app resource request.");
        return server.appReadResource(uri, signal);
      },
      catch: failure,
    }),
});
export class McpAppService extends ServiceMap.Service<
  McpAppService,
  Effect.Success<typeof makeMcpAppService>
>()("t3/mcpApps/McpAppService") {}
export const makeMcpAppService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const provider = yield* ProviderService;
  const hub = Option.getOrUndefined(yield* Effect.serviceOption(McpHub));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const authorize = (input: { threadId: McpAppToolInfoInput["threadId"]; attachmentId: string }) =>
    Effect.gen(function* () {
      const thread = (yield* engine.getReadModel()).threads.find(
        (thread) => thread.id === input.threadId && !thread.deletedAt && !thread.archivedAt,
      );
      if (
        !thread ||
        !MCP_APP_PROVIDERS.has(thread.session?.providerName ?? "") ||
        !provider.mcpApps
      )
        return yield* new McpAppError({ message: "Send a message to reconnect." });
      const rows = yield* sql<{
        reference: string;
      }>`SELECT i.reference_json AS reference FROM mcp_app_instances i
      JOIN projection_thread_activities a ON a.activity_id=i.activity_id AND a.thread_id=i.thread_id
      JOIN attachments f ON f.attachment_id=i.attachment_id AND f.lifecycle='ready'
      JOIN attachment_owners o ON o.attachment_id=i.attachment_id AND o.owner_kind='activity' AND o.owner_id=i.activity_id
      WHERE i.thread_id=${input.threadId} AND i.attachment_id=${input.attachmentId} AND a.kind='mcpApp'
      AND json_extract(a.payload_json,'$.reference.attachmentId')=i.attachment_id LIMIT 1`;
      const reference = yield* Effect.try({
        try: () => readMcpAppReference(JSON.parse(rows[0]?.reference ?? "null")),
        catch: failure,
      });
      if (!reference) return yield* failure();
      // An app captured under another provider (before a handoff) never reaches this session.
      if (mcpAppReferenceProvider(reference) !== thread.session?.providerName)
        return yield* new McpAppError({
          message: "This app belongs to an earlier provider session in this thread.",
        });
      // Servers F5's hub serves to this conversation are reached directly, so apps work
      // whatever the provider's own resource and tool-call support.
      const hubServer = reference.target
        ? undefined
        : hub?.sessionServer?.(input.threadId, reference.server);
      return {
        reference,
        apps: hubServer ? hubMcpApps(hubServer, provider.mcpApps) : provider.mcpApps,
      };
    });
  const inspectTool = (input: McpAppToolInfoInput) =>
    Effect.gen(function* () {
      const { reference, apps } = yield* authorize(input);
      const sessionIdentity = yield* apps.identity(input.threadId);
      const tools = yield* apps.listTools({ threadId: input.threadId, server: reference.server });
      if ((yield* apps.identity(input.threadId)) !== sessionIdentity) return yield* failure();
      const policy = findMcpAppToolPolicy(tools, input.name);
      if (!policy)
        return yield* new McpAppError({ message: "This tool is not available to the MCP app." });
      return { reference, apps, info: { ...policy, sessionIdentity } satisfies McpAppToolInfo };
    });
  // Approvals the user gave, held in memory: a restart or a new session asks again.
  const approvals = new Map<string, ApprovalGrant>();
  const allowances = new Map<string, string>();
  const allowanceKey = (input: { threadId: string; attachmentId: string; name: string }) =>
    JSON.stringify([input.threadId, input.attachmentId, input.name]);
  const sweepApprovals = (now: number) => {
    for (const [token, grant] of approvals) if (grant.expiresAt <= now) approvals.delete(token);
  };
  const mintApproval = (
    input: { threadId: string; attachmentId: string; name: string; arguments: unknown },
    sessionIdentity: string,
  ) =>
    Effect.suspend(() => {
      const now = Date.now();
      sweepApprovals(now);
      let pending = 0;
      for (const grant of approvals.values()) if (grant.threadId === input.threadId) pending += 1;
      if (pending >= MAX_PENDING_APPROVALS_PER_THREAD)
        return Effect.fail(
          new McpAppError({
            message:
              "Too many approved MCP app calls are waiting in this thread. Try again shortly.",
          }),
        );
      const approvalToken = crypto.randomUUID();
      approvals.set(approvalToken, {
        threadId: input.threadId,
        attachmentId: input.attachmentId,
        tool: input.name,
        sessionIdentity,
        argumentsHash: hashArguments(input.arguments),
        expiresAt: now + APPROVAL_TOKEN_TTL_MS,
      });
      return Effect.succeed(approvalToken);
    });
  /**
   * What a tool is. Asking has no side effect, except that a call the user allowed for this
   * session gets its token here, bound to these arguments.
   */
  const toolInfo = (input: McpAppToolInfoInput) =>
    Effect.gen(function* () {
      const { info } = yield* inspectTool(input);
      if (info.readOnlyHint || input.arguments === undefined) return info;
      const key = allowanceKey(input);
      const allowedFor = allowances.get(key);
      if (allowedFor === undefined) return info;
      if (allowedFor !== info.sessionIdentity) {
        allowances.delete(key);
        return info;
      }
      const approvalToken = yield* mintApproval(
        { ...input, arguments: input.arguments },
        info.sessionIdentity,
      );
      return { ...info, approvalToken, preapproved: true } satisfies McpAppToolInfo;
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  /**
   * The user's Allow in the approval dialog: the only way a token is minted for a reviewed call.
   * The token binds the reviewed arguments to one call within 60 seconds.
   */
  const approveToolCall = (input: McpAppApproveToolCallInput) =>
    Effect.gen(function* () {
      yield* encode(input.arguments, 65536);
      const { info } = yield* inspectTool(input);
      if (info.sessionIdentity !== input.sessionIdentity)
        return yield* new McpAppError({
          message: "The app session changed. Review the tool call again.",
        });
      if (info.readOnlyHint)
        return yield* new McpAppError({ message: "This tool is read-only and needs no approval." });
      if (input.forSession) {
        const key = allowanceKey(input);
        if (allowances.size >= MAX_ALLOWANCES && !allowances.has(key))
          allowances.delete(allowances.keys().next().value!);
        allowances.set(key, info.sessionIdentity);
      }
      return { approvalToken: yield* mintApproval(input, info.sessionIdentity) };
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  /** Takes the token out first, so a reused or raced token never authorizes a second call. */
  const consumeApproval = (input: McpAppCallToolInput) => {
    const grant = input.approvalToken ? approvals.get(input.approvalToken) : undefined;
    if (input.approvalToken) approvals.delete(input.approvalToken);
    return (
      grant !== undefined &&
      grant.expiresAt > Date.now() &&
      grant.threadId === input.threadId &&
      grant.attachmentId === input.attachmentId &&
      grant.tool === input.name &&
      grant.sessionIdentity === input.sessionIdentity &&
      grant.argumentsHash === hashArguments(input.arguments)
    );
  };
  interface Receipt {
    readonly threadId: string;
    readonly attachmentId: string;
    readonly tool: string;
    readonly argumentsHash: string;
    readonly status: string;
    readonly createdAt: string;
  }
  const receiptCutoff = () => new Date(Date.now() - RECEIPT_TTL_MS).toISOString();
  /** Expired receipts are never replayed, whether or not a prune has removed them yet. */
  const readReceipt = (operationId: string) =>
    sql<Receipt>`
      SELECT thread_id AS "threadId", attachment_id AS "attachmentId", tool,
        arguments_hash AS "argumentsHash", status, created_at AS "createdAt"
      FROM mcp_app_tool_call_receipts
      WHERE operation_id=${operationId} AND created_at >= ${receiptCutoff()}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  // Suspended, so each prune uses the current time, not the time the service started.
  const pruneReceipts = Effect.suspend(() =>
    sql`DELETE FROM mcp_app_tool_call_receipts WHERE created_at < ${receiptCutoff()}`.pipe(
      Effect.ignore,
    ),
  );
  yield* pruneReceipts;
  const replay = (receipt: Receipt, input: McpAppCallToolInput, argumentsHash: string) =>
    Effect.gen(function* () {
      if (
        receipt.threadId !== input.threadId ||
        receipt.attachmentId !== input.attachmentId ||
        receipt.tool !== input.name ||
        receipt.argumentsHash !== argumentsHash
      )
        return yield* new McpAppError({
          message: "This operation id belongs to a different tool call.",
        });
      if (receipt.status === "running")
        return yield* new McpAppError({
          message:
            Date.now() - Date.parse(receipt.createdAt) > RECEIPT_RUNNING_STALE_MS
              ? "This tool call's outcome is unknown. Check before calling it again."
              : "This tool call is already running. It is never sent twice.",
        });
      if (receipt.status === "failed")
        return yield* new McpAppError({
          message:
            "This tool call did not complete, and its outcome may be unknown. Check before calling it again.",
        });
      // Results are not kept: the receipt only stops the tool from running twice.
      return yield* new McpAppError({
        message: "This tool call already ran. Check the app before calling it again.",
      });
    });
  const callTool = (input: McpAppCallToolInput) =>
    Effect.gen(function* () {
      yield* encode(input.arguments, 65536);
      // Authorized before any replay: an archived thread or a replaced session gets nothing back.
      const { apps, reference, info } = yield* inspectTool(input);
      if (info.sessionIdentity !== input.sessionIdentity)
        return yield* new McpAppError({
          message: "The app session changed. Review the tool call again.",
        });
      const send = (approved: boolean) =>
        apps
          .callTool({
            threadId: input.threadId,
            server: reference.server,
            tool: input.name,
            arguments: input.arguments,
            sessionIdentity: input.sessionIdentity,
            approved,
          })
          .pipe(
            Effect.flatMap((response) =>
              Effect.gen(function* () {
                yield* encode(response, MCP_APP_MAX_TOOL_RESULT_BYTES);
                const result = readMcpAppToolResult(response);
                if (!result) return yield* failure();
                return result;
              }),
            ),
          );
      // Read-only tools, which apps poll, keep no receipt.
      if (info.readOnlyHint) return yield* send(false);
      const argumentsHash = hashArguments(input.arguments);
      const earlier = yield* readReceipt(input.operationId);
      if (earlier) return yield* replay(earlier, input, argumentsHash);
      yield* pruneReceipts;
      const claimed = yield* sql<{ operationId: string }>`
        INSERT INTO mcp_app_tool_call_receipts(operation_id,thread_id,attachment_id,tool,arguments_hash,status,created_at)
        VALUES(${input.operationId},${input.threadId},${input.attachmentId},${input.name},${argumentsHash},'running',${new Date().toISOString()})
        ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id AS "operationId"`;
      if (claimed.length === 0) {
        const raced = yield* readReceipt(input.operationId);
        return yield* raced ? replay(raced, input, argumentsHash) : failure();
      }
      // Consumed after the claim, so a concurrent retry with the same token replays the
      // running receipt instead of failing for want of approval.
      if (!consumeApproval(input)) {
        yield* sql`DELETE FROM mcp_app_tool_call_receipts WHERE operation_id=${input.operationId}`;
        return yield* new McpAppError({ message: "User approval is required for this tool call." });
      }
      // The mutation is sent once. A timeout or session change never triggers a replay. Any end
      // other than success, interruption included, marks the receipt failed.
      return yield* send(true).pipe(
        // The tool ran: a failed bookkeeping write must not turn its result into an error.
        Effect.tap(() =>
          sql`UPDATE mcp_app_tool_call_receipts SET status='done' WHERE operation_id=${input.operationId}`.pipe(
            Effect.ignore,
          ),
        ),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : sql`UPDATE mcp_app_tool_call_receipts SET status='failed' WHERE operation_id=${input.operationId} AND status='running'`.pipe(
                Effect.ignore,
              ),
        ),
      );
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  const readResource = (input: McpAppReadResourceInput) =>
    Effect.gen(function* () {
      const { apps, reference } = yield* authorize(input);
      const response = yield* apps.readResource({
        ...(reference.originCallId ? { originCallId: reference.originCallId } : {}),
        ...(reference.target ? { target: reference.target } : {}),
        threadId: input.threadId,
        server: reference.server,
        uri: input.uri,
      });
      yield* encode(response, 256 * 1024);
      return response;
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  /**
   * App and page state written before the thread's last context reset is never delivered, so
   * it must not use up the budget either. Run inside a write's transaction.
   */
  const deleteStaleContext = (threadId: string) =>
    Effect.gen(function* () {
      const boundary = sql`coalesce((SELECT created_at FROM thread_context_boundaries WHERE thread_id=${threadId} AND prepared=1),'')`;
      yield* sql`DELETE FROM mcp_app_model_context WHERE thread_id=${threadId} AND updated_at < ${boundary}`;
      yield* sql`DELETE FROM html_render_model_context WHERE thread_id=${threadId} AND updated_at < ${boundary}`;
    });
  const updateModelContext = (input: McpAppUpdateModelContextInput) =>
    Effect.gen(function* () {
      const { reference } = yield* authorize(input);
      const context = {
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.structuredContent === undefined
          ? {}
          : { structuredContent: input.structuredContent }),
      };
      const json = yield* encode(context, 32768);
      const message = formatMcpAppContextEntry(reference.server, reference.tool, context);
      if (!message)
        return yield* new McpAppError({
          message: "The app state exceeds this thread's context budget.",
        });
      const messageBytes = Buffer.byteLength(message) + 1;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!input.content?.length && input.structuredContent === undefined) {
            yield* sql`DELETE FROM mcp_app_model_context WHERE thread_id=${input.threadId} AND server=${reference.server} AND resource_uri=${reference.resourceUri}`;
            return;
          }
          yield* deleteStaleContext(input.threadId);
          const usage = (yield* sql<{
            count: number;
            bytes: number;
          }>`SELECT count(*) AS count,coalesce(sum(message_bytes),0) AS bytes FROM mcp_app_model_context WHERE thread_id=${input.threadId} AND NOT (server=${reference.server} AND resource_uri=${reference.resourceUri})`)[0];
          // Interactive pages share the turn's block, so their state counts against it too, but
          // only state that is delivered: while pages are off, saved page state stays behind.
          const pages = (yield* pagesEnabled) ? (yield* livePages(input.threadId)).bytes : 0;
          if (!usage || usage.bytes + pages + messageBytes > MAX_MCP_APP_CONTEXT_BYTES)
            return yield* new McpAppError({
              message: "This thread's MCP app context budget is full.",
            });
          if (usage.count >= 20)
            return yield* new McpAppError({
              message: "This thread has reached its MCP app context limit.",
            });
          yield* sql`INSERT INTO mcp_app_model_context(attachment_id,thread_id,server,resource_uri,context_json,message_bytes,updated_at) VALUES(${input.attachmentId},${input.threadId},${reference.server},${reference.resourceUri},${json},${messageBytes},${new Date().toISOString()}) ON CONFLICT(thread_id,server,resource_uri) DO UPDATE SET attachment_id=excluded.attachment_id,context_json=excluded.context_json,message_bytes=excluded.message_bytes,updated_at=excluded.updated_at`;
        }),
      );
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  /**
   * The provider an app's session resumes on. It uses the same app lookup and provider check
   * as a call, without the liveness check, so a reconnect never starts a session for a thread
   * without that app, or for an app captured under an earlier provider.
   */
  const resumeTarget = (input: McpAppEnsureSessionInput) =>
    authorize(input).pipe(Effect.map(({ reference }) => mcpAppReferenceProvider(reference)));
  /** Page state that reaches the agent: live, current pages, while pages are on. */
  const livePages = (threadId: string, exceptAttachmentId = "") =>
    sql<{ count: number; bytes: number }>`
      SELECT count(*) AS count,coalesce(sum(message_bytes),0) AS bytes FROM html_render_model_context h
      WHERE h.thread_id=${threadId} AND h.attachment_id<>${exceptAttachmentId} AND ${livePageFilter(sql, threadId)}`.pipe(
      Effect.map((rows) => ({ count: rows[0]?.count ?? 0, bytes: rows[0]?.bytes ?? 0 })),
    );
  const pagesEnabled = settings
    ? settings.getSettings.pipe(
        Effect.map((value) => value.htmlRenderInteractivity === true),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);
  /**
   * What an interactive HTML page tells the agent. Only pages an agent published in this
   * thread qualify, and only while the reader has interactive pages on.
   */
  const updateHtmlRenderContext = (input: HtmlRenderUpdateModelContextInput) =>
    Effect.gen(function* () {
      const enabled = yield* pagesEnabled;
      // Clearing always works, so state from before the reader turned pages off can go.
      if (!enabled && input.structuredContent !== undefined)
        return yield* new McpAppError({
          message: "Interactive HTML pages are off. Turn them on in Settings → Conversation.",
        });
      const thread = (yield* engine.getReadModel()).threads.find(
        (thread) => thread.id === input.threadId && !thread.deletedAt && !thread.archivedAt,
      );
      if (!thread) return yield* new McpAppError({ message: "This thread is unavailable." });
      const page = (yield* sql<{ title: string | null }>`
        SELECT json_extract(payload_json,'$.htmlRender.title') AS title FROM projection_thread_activities
        WHERE thread_id=${input.threadId} AND kind='htmlRender'
        AND json_extract(payload_json,'$.htmlRender.attachmentId')=${input.attachmentId} LIMIT 1`)[0];
      if (!page?.title) return yield* failure();
      if (input.structuredContent === undefined) {
        yield* sql`DELETE FROM html_render_model_context WHERE attachment_id=${input.attachmentId} AND thread_id=${input.threadId}`;
        return;
      }
      const json = yield* encode(input.structuredContent, HTML_RENDER_MAX_STATE_BYTES).pipe(
        Effect.mapError(
          () =>
            new McpAppError({
              message: PAGE_STATE_TOO_LARGE,
            }),
        ),
      );
      const message = formatHtmlRenderContextEntry(page.title, input.structuredContent);
      // Escaping `<` and `>` can grow state the page sent within its own limit.
      if (!message) return yield* new McpAppError({ message: PAGE_STATE_TOO_LARGE });
      const messageBytes = Buffer.byteLength(message) + 1;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // A page a newer version replaced no longer describes what the reader sees. Checked in
          // the transaction, so it cannot race the replacement's cleanup.
          const replaced = yield* sql`
            SELECT 1 FROM projection_thread_activities
            WHERE thread_id=${input.threadId} AND kind='htmlRender'
            AND json_extract(payload_json,'$.htmlRender.replaces')=${input.attachmentId} LIMIT 1`;
          if (replaced.length > 0)
            return yield* new McpAppError({
              message:
                "A newer version replaced this page, so its state no longer reaches the agent.",
            });
          yield* deleteStaleContext(input.threadId);
          const apps =
            (yield* sql<{ bytes: number }>`
            SELECT coalesce(sum(message_bytes),0) AS bytes FROM mcp_app_model_context WHERE thread_id=${input.threadId}`)[0]
              ?.bytes ?? 0;
          // Pages rewound away or replaced no longer reach the agent, so they use no budget.
          const { count: pages, bytes: otherPages } = yield* livePages(
            input.threadId,
            input.attachmentId,
          );
          if (apps + otherPages + messageBytes > MAX_MCP_APP_CONTEXT_BYTES)
            return yield* new McpAppError({ message: "This thread's app state budget is full." });
          // Pages may use at most half the budget, so they never starve MCP apps.
          if (otherPages + messageBytes > MAX_HTML_RENDER_CONTEXT_BYTES)
            return yield* new McpAppError({
              message: "This thread's interactive page state is full. Clear a page's state first.",
            });
          if (pages >= 20)
            return yield* new McpAppError({
              message: "This thread has reached its interactive page limit.",
            });
          yield* sql`INSERT INTO html_render_model_context(attachment_id,thread_id,title,context_json,message_bytes,updated_at)
            VALUES(${input.attachmentId},${input.threadId},${page.title},${json},${messageBytes},${new Date().toISOString()})
            ON CONFLICT(attachment_id) DO UPDATE SET title=excluded.title,context_json=excluded.context_json,message_bytes=excluded.message_bytes,updated_at=excluded.updated_at`;
        }),
      );
    }).pipe(Effect.mapError((error) => (error instanceof McpAppError ? error : failure())));
  return {
    toolInfo,
    approveToolCall,
    callTool,
    readResource,
    updateModelContext,
    updateHtmlRenderContext,
    resumeTarget,
  };
});
export const McpAppServiceLive = Layer.effect(McpAppService, makeMcpAppService);
