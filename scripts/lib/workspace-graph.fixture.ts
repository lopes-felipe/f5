import type { WorkspaceGraph } from "./workspace-graph.ts";

/** A small graph shaped like F5's: contracts <- shared <- apps, scripts include server sources. */
export const sampleGraph: WorkspaceGraph = {
  workspaces: [
    { name: "contracts", dir: "packages/contracts", deps: [], includes: [] },
    { name: "shared", dir: "packages/shared", deps: ["contracts"], includes: [] },
    { name: "web", dir: "apps/web", deps: ["contracts", "shared"], includes: [] },
    {
      name: "server",
      dir: "apps/server",
      deps: ["contracts", "shared"],
      includes: ["scripts/lib"],
    },
    {
      name: "scripts",
      dir: "scripts",
      deps: ["shared"],
      includes: ["apps/server/src/spawn/resolveCommand.ts"],
    },
  ],
};
