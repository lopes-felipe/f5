import { Schema } from "effect";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas";

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const McpResourceRouting = Schema.Struct({
  originCallId: Schema.optionalKey(Name),
  target: Schema.optionalKey(Schema.Struct({ connectorId: Name, linkId: Schema.NullOr(Name) })),
});
export type McpResourceRouting = typeof McpResourceRouting.Type;
const AppFields = { threadId: ThreadId, attachmentId: Name };
const ToolArguments = Schema.Record(Schema.String, Schema.Unknown);
export const McpAppToolInfoInput = Schema.Struct({
  ...AppFields,
  name: Name,
  /**
   * The call's arguments. When the user allowed this tool for the session, the answer carries
   * a token bound to exactly these. Asking never mints a token otherwise.
   */
  arguments: Schema.optionalKey(ToolArguments),
});
export type McpAppToolInfoInput = typeof McpAppToolInfoInput.Type;
export const McpAppCallToolInput = Schema.Struct({
  ...AppFields,
  name: Name,
  arguments: ToolArguments,
  /** Single use, valid for 60 seconds; required for tools that are not read-only. */
  approvalToken: Schema.optionalKey(Name),
  /**
   * The client's id for this call. A request that repeats the id for the same call never calls
   * a tool that is not read-only again; one that repeats it for a different call is refused.
   */
  operationId: Name,
  sessionIdentity: Name,
});
export type McpAppCallToolInput = typeof McpAppCallToolInput.Type;
export const McpAppReadResourceInput = Schema.Struct({
  ...AppFields,
  uri: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type McpAppReadResourceInput = typeof McpAppReadResourceInput.Type;
export const McpAppUpdateModelContextInput = Schema.Struct({
  ...AppFields,
  content: Schema.optionalKey(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(100))),
  structuredContent: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type McpAppUpdateModelContextInput = typeof McpAppUpdateModelContextInput.Type;
/**
 * The user's Allow in the approval dialog. It returns a single-use token, valid for 60 seconds,
 * bound to these arguments. With `forSession`, this app may also call the tool with any
 * arguments, without asking, until the session changes.
 */
export const McpAppApproveToolCallInput = Schema.Struct({
  ...AppFields,
  name: Name,
  sessionIdentity: Name,
  toolDigest: Schema.optionalKey(Name),
  arguments: ToolArguments,
  forSession: Schema.optionalKey(Schema.Boolean),
});
export type McpAppApproveToolCallInput = typeof McpAppApproveToolCallInput.Type;
export const McpAppToolCallApproval = Schema.Struct({ approvalToken: Name });
export type McpAppToolCallApproval = typeof McpAppToolCallApproval.Type;
/**
 * Resumes the thread's provider session for one of its apps, without sending a turn. The app
 * must belong to the thread's current provider.
 */
export const McpAppEnsureSessionInput = Schema.Struct(AppFields);
export type McpAppEnsureSessionInput = typeof McpAppEnsureSessionInput.Type;
export const McpAppToolInfo = Schema.Struct({
  name: Name,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  readOnlyHint: Schema.Boolean,
  sessionIdentity: Name,
  toolDigest: Schema.optionalKey(Name),
  /**
   * Only when the user allowed this tool for the session and it was asked about with its
   * arguments: the call needs no review.
   */
  approvalToken: Schema.optionalKey(Name),
  preapproved: Schema.optionalKey(Schema.Boolean),
});
export type McpAppToolInfo = typeof McpAppToolInfo.Type;
export const McpAppToolResult = Schema.Struct({
  content: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(1000)),
  structuredContent: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  isError: Schema.optionalKey(Schema.Boolean),
  _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type McpAppToolResult = typeof McpAppToolResult.Type;
export const MCP_APPS_WS_METHODS = {
  toolInfo: "mcpApps.toolInfo",
  callTool: "mcpApps.callTool",
  readResource: "mcpApps.readResource",
  updateModelContext: "mcpApps.updateModelContext",
  ensureSession: "mcpApps.ensureSession",
  approveToolCall: "mcpApps.approveToolCall",
} as const;
