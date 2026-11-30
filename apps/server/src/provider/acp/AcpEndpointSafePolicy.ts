import { endpointSafeShellRefusal } from "../endpointSafeShell.ts";
import { acpExecuteCommand, acpExecuteDirectory } from "./AcpReadOnlyWorkflowPolicy.ts";

/**
 * Why "Endpoint-safe commands" refuses an `execute` request, or undefined when the request may go
 * on: another kind of tool call, a command F5 can't read from the raw input (the provider's own
 * checks then apply), or one that passes the policy. ACP tells the agent only that the request
 * was rejected, so the reason is for the thread's activity, not for the model.
 *
 * A request is refused whatever the thread's access mode: the setting asks F5 not to run these
 * commands at all, and the person who turned it on can turn it off.
 */
export function acpEndpointSafeRefusal(
  toolCall: { readonly kind?: string | null | undefined; readonly rawInput?: unknown },
  context: { readonly cwd?: string | undefined; readonly homeDirectory?: string | undefined },
): string | undefined {
  if (toolCall.kind !== "execute") return undefined;
  const command = acpExecuteCommand(toolCall.rawInput);
  if (command === undefined) return undefined;
  // The thread's folder stays the only place a recursive delete may reach; the request's own
  // directory only says where its relative paths start.
  return endpointSafeShellRefusal(command, {
    cwd: context.cwd,
    workingDirectory: acpExecuteDirectory(toolCall.rawInput) ?? context.cwd,
    homeDirectory: context.homeDirectory,
  });
}
