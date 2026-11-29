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
  /** The arguments the user will review; an approval token is bound to exactly these. */
  arguments: Schema.optionalKey(ToolArguments),
});
export type McpAppToolInfoInput = typeof McpAppToolInfoInput.Type;
export const McpAppCallToolInput = Schema.Struct({
  ...AppFields,
  name: Name,
  arguments: ToolArguments,
  /** Single use, valid for 60 seconds; required for tools that are not read-only. */
  approvalToken: Schema.optionalKey(Name),
  /** The client's id for this call; a retry with the same id never calls the tool again. */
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
/** Lets this app call one tool without asking again until the session changes. */
export const McpAppAllowForSessionInput = Schema.Struct({
  ...AppFields,
  name: Name,
  sessionIdentity: Name,
});
export type McpAppAllowForSessionInput = typeof McpAppAllowForSessionInput.Type;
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
  /** For a tool that is not read-only and was asked about with its arguments. */
  approvalToken: Schema.optionalKey(Name),
  /** The user allowed this tool for the session, so the call needs no review. */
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
  allowForSession: "mcpApps.allowForSession",
} as const;
