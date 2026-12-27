import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadId } from "@t3tools/contracts";
import {
  callThreadTool,
  coordinatorToolNames,
  READ_ONLY_THREAD_TOOL_NAMES,
  threadToolDefinitions,
  THREAD_TOOL_TIMEOUT_MS,
  type ThreadMcpBroker,
  type ThreadToolAccess,
} from "../../mcp/threadMcpTools.ts";
import type { McpToolProvenance } from "../claudeMandatoryPolicy.ts";
import { chooseServerName } from "../../mcp/previewMcpTools.ts";
import type { ClaudePreviewServer } from "./claudeAgentBrowser.ts";

export function makeClaudeThreadMcpServer(input: {
  readonly broker: ThreadMcpBroker["Service"];
  readonly threadId: ThreadId;
  readonly existingServerNames: ReadonlySet<string>;
  /** Read-only workflow turns get only the tools that read. Defaults to full. */
  readonly access?: ThreadToolAccess;
  readonly coordinatorRun?: string | undefined;
}): ClaudePreviewServer {
  const serverName = chooseServerName("f5_thread", input.existingServerNames);
  return {
    serverName,
    config: createSdkMcpServer({
      name: serverName,
      version: "1",
      timeout: THREAD_TOOL_TIMEOUT_MS,
      tools: threadToolDefinitions(input.access ?? "full", true).map((definition) =>
        tool(
          definition.name,
          definition.description,
          definition.shape,
          async (args) => {
            const access =
              input.access === "coordinator" &&
              (!input.coordinatorRun ||
                input.broker.coordinatorRuns?.get(input.threadId) !== input.coordinatorRun)
                ? "read-only"
                : (input.access ?? "full");
            const result = await callThreadTool(
              { ...input, access, claudeSdk: true },
              definition.name,
              args,
            );
            return {
              content: result.content.map((block) => ({ ...block })),
              ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
              ...(result.isError ? { isError: true } : {}),
            };
          },
          {
            annotations: { ...definition.annotations, title: definition.title },
            alwaysLoad: definition.alwaysLoad,
          },
        ),
      ),
    }),
  };
}

/**
 * True only for one of F5's read-only thread tools (`thread_read` and the forge reads) on the
 * thread server this session installed. Another server with a look-alike name or a non-SDK
 * source is not F5's.
 */
export function isF5ReadOnlyThreadTool(
  toolName: string,
  mcpServer: McpToolProvenance | undefined,
  serverName: string,
  coordinator = false,
): boolean {
  const prefix = `mcp__${serverName}__`;
  if (
    !toolName.startsWith(prefix) ||
    !(
      READ_ONLY_THREAD_TOOL_NAMES.has(toolName.slice(prefix.length)) ||
      (coordinator && coordinatorToolNames.has(toolName.slice(prefix.length)))
    )
  )
    return false;
  // Without provenance only the name identifies the server. `chooseServerName` picked a name no
  // configured server uses, so the name alone still points at F5's server.
  return mcpServer === undefined || (mcpServer.source === "sdk" && mcpServer.name === serverName);
}

export function isF5SendToUserTool(
  toolName: string,
  mcpServer: McpToolProvenance | undefined,
  serverName: string,
): boolean {
  return (
    toolName === `mcp__${serverName}__send_to_user` &&
    (mcpServer === undefined || (mcpServer.source === "sdk" && mcpServer.name === serverName))
  );
}
