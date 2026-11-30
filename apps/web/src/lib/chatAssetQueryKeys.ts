import type { QueryClient } from "@tanstack/react-query";

export const chatAssetQueryKeys = {
  all: ["chat-asset"] as const,
  workspace: (cwd: string) => ["chat-asset", cwd] as const,
  file: (cwd: string | undefined, path: string | undefined) => ["chat-asset", cwd, path] as const,
};
export async function invalidateChatAssetQueries(
  client: QueryClient,
  queryKey: readonly unknown[],
): Promise<void> {
  // If the first grant was still loading, the next fetch must read after the change.
  await client.cancelQueries({ queryKey, fetchStatus: "fetching" });
  await client.invalidateQueries({ queryKey });
}
