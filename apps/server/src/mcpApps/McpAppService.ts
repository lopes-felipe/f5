import { formatMcpAppContextEntry, MAX_MCP_APP_CONTEXT_BYTES } from "./McpAppContext.ts";
import { createHash } from "node:crypto";
import { stringifyWithinBytes } from "@t3tools/shared/boundedJson";
import type {
  McpAppAllowForSessionInput,
  McpAppCallToolInput,
  McpAppEnsureSessionInput,
  McpAppReadResourceInput,
  McpAppToolInfoInput,
  McpAppToolInfo,
  McpAppUpdateModelContextInput,
} from "@t3tools/contracts";
import {
  MCP_APP_MAX_TOOL_RESULT_BYTES,
  MCP_APP_PROVIDERS,
  mcpAppReferenceProvider,
  readMcpAppReference,
  readMcpAppToolResult,
  findMcpAppToolPolicy,
} from "@t3tools/shared/mcpApp";
import { Data, Effect, Layer, Option, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { McpHub, type McpHubSessionServer } from "../mcp/hub/McpHub.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProviderServiceError } from "../provider/Errors.ts";
import type { ProviderMcpApps } from "../provider/Services/ProviderAdapter.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";

const APPROVAL_TOKEN_TTL_MS = 60_000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_APPROVALS = 1000;
const MAX_ALLOWANCES = 1000;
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
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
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
  const toolInfo = (input: McpAppToolInfoInput) =>
    inspectTool(input).pipe(
      Effect.map(({ info }) => {
        if (info.readOnlyHint || input.arguments === undefined) return info;
        const key = allowanceKey(input);
        const allowedFor = allowances.get(key);
        if (allowedFor !== undefined && allowedFor !== info.sessionIdentity) allowances.delete(key);
        const now = Date.now();
        sweepApprovals(now);
        if (approvals.size >= MAX_PENDING_APPROVALS) return info;
        const approvalToken = crypto.randomUUID();
        approvals.set(approvalToken, {
          threadId: input.threadId,
          attachmentId: input.attachmentId,
          tool: input.name,
          sessionIdentity: info.sessionIdentity,
          argumentsHash: hashArguments(input.arguments),
          expiresAt: now + APPROVAL_TOKEN_TTL_MS,
        });
        return {
          ...info,
          approvalToken,
          ...(allowedFor === info.sessionIdentity ? { preapproved: true } : {}),
        };
      }),
      Effect.mapError((error) => (error instanceof McpAppError ? error : failure())),
    );
  const allowForSession = (input: McpAppAllowForSessionInput) =>
    inspectTool(input).pipe(
      Effect.flatMap(({ info }) =>
        info.sessionIdentity === input.sessionIdentity
          ? Effect.sync(() => {
              if (allowances.size >= MAX_ALLOWANCES && !allowances.has(allowanceKey(input)))
                allowances.delete(allowances.keys().next().value!);
              allowances.set(allowanceKey(input), info.sessionIdentity);
            })
          : Effect.fail(
              new McpAppError({ message: "The app session changed. Review the tool call again." }),
            ),
      ),
      Effect.mapError((error) => (error instanceof McpAppError ? error : failure())),
    );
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
  const readReceipt = (operationId: string) =>
    sql<{ status: string; result: string | null }>`
      SELECT status, result_json AS result FROM mcp_app_tool_call_receipts WHERE operation_id=${operationId}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  const replay = (receipt: { status: string; result: string | null }) =>
    Effect.gen(function* () {
      if (receipt.status === "running")
        return yield* new McpAppError({
          message: "This tool call is already running. It is never sent twice.",
        });
      const result =
        receipt.status === "done" && receipt.result
          ? readMcpAppToolResult(JSON.parse(receipt.result))
          : undefined;
      if (!result) return yield* failure();
      return result;
    });
  const callTool = (input: McpAppCallToolInput) =>
    Effect.gen(function* () {
      yield* encode(input.arguments, 65536);
      const earlier = yield* readReceipt(input.operationId);
      if (earlier) return yield* replay(earlier);
      const { apps, reference, info } = yield* inspectTool(input);
      if (info.sessionIdentity !== input.sessionIdentity)
        return yield* new McpAppError({
          message: "The app session changed. Review the tool call again.",
        });
      const approved = !info.readOnlyHint && consumeApproval(input);
      if (!info.readOnlyHint && !approved)
        return yield* new McpAppError({ message: "User approval is required for this tool call." });
      const createdAt = new Date().toISOString();
      yield* sql`DELETE FROM mcp_app_tool_call_receipts WHERE created_at < ${new Date(Date.now() - RECEIPT_TTL_MS).toISOString()}`;
      const claimed = yield* sql<{ operationId: string }>`
        INSERT INTO mcp_app_tool_call_receipts(operation_id,thread_id,attachment_id,tool,status,result_json,created_at)
        VALUES(${input.operationId},${input.threadId},${input.attachmentId},${input.name},'running',NULL,${createdAt})
        ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id AS "operationId"`;
      if (claimed.length === 0) {
        const raced = yield* readReceipt(input.operationId);
        return yield* raced ? replay(raced) : failure();
      }
      // The mutation is sent once. A timeout or session change never triggers a replay.
      const outcome = yield* apps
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
              const json = yield* encode(response, MCP_APP_MAX_TOOL_RESULT_BYTES);
              const result = readMcpAppToolResult(response);
              if (!result) return yield* failure();
              return { json, result };
            }),
          ),
          Effect.exit,
        );
      if (outcome._tag === "Success") {
        yield* sql`UPDATE mcp_app_tool_call_receipts SET status='done',result_json=${JSON.stringify(outcome.value.result)} WHERE operation_id=${input.operationId}`;
        return outcome.value.result;
      }
      yield* sql`UPDATE mcp_app_tool_call_receipts SET status='failed' WHERE operation_id=${input.operationId}`;
      return yield* Effect.failCause(outcome.cause);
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
          const usage = (yield* sql<{
            count: number;
            bytes: number;
          }>`SELECT count(*) AS count,coalesce(sum(message_bytes),0) AS bytes FROM mcp_app_model_context WHERE thread_id=${input.threadId} AND NOT (server=${reference.server} AND resource_uri=${reference.resourceUri})`)[0];
          if (!usage || usage.bytes + messageBytes > MAX_MCP_APP_CONTEXT_BYTES)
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
  return { toolInfo, allowForSession, callTool, readResource, updateModelContext, resumeTarget };
});
export const McpAppServiceLive = Layer.effect(McpAppService, makeMcpAppService);
