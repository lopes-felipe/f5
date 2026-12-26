import {
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type ProjectId,
  type ServerConfig,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { ensureNativeApi } from "../nativeApi";
import { useStore } from "../store";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import { newCommandId, newProjectId } from "./utils";

const pathKey = (cwd: string) => {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
};
type Project = ReturnType<typeof useStore.getState>["projects"][number];
const pendingProjectIds = new Set<ProjectId>();
const registrations = new Map<string, Promise<Project>>();

export function waitForRegisteredProject(
  projectId: ProjectId,
  newlyRegistered = false,
): Promise<Project> {
  const current = useStore.getState().projects.find((project) => project.id === projectId);
  if (current) return Promise.resolve(current);
  if (!newlyRegistered && !pendingProjectIds.has(projectId))
    return Promise.reject(
      new Error("The selected F5 project no longer exists. Refresh PR Hub and retry."),
    );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error("Project was added, but F5 has not received the update. Refresh and retry."),
      );
    }, 10000);
    const check = () => {
      const project = useStore.getState().projects.find((item) => item.id === projectId);
      if (project) {
        clearTimeout(timer);
        unsubscribe();
        resolve(project);
      }
    };
    const unsubscribe = useStore.subscribe(check);
    check();
  });
}

/** Register only the project. The caller decides which thread or PR action follows. */
export function registerProjectFromPath(
  cwd: string,
  title?: string,
  environmentId = "local",
): Promise<Project> {
  const key = environmentId + "\0" + pathKey(cwd);
  const existing = useStore
    .getState()
    .projects.find(
      (project) =>
        (project.environmentId ?? "local") === environmentId &&
        pathKey(project.cwd) === pathKey(cwd),
    );
  if (existing) return Promise.resolve(existing);
  const pending = registrations.get(key);
  if (pending) return pending;
  const work = (async () => {
    const projectId = newProjectId();
    pendingProjectIds.add(projectId);
    try {
      const api = ensureNativeApi();
      const transport =
        environmentId === "local"
          ? undefined
          : (await import("../wsNativeApi")).phoneAccessTransport();
      const config = await (
        transport
          ? transport.request<ServerConfig>(WS_METHODS.serverGetConfig, { environmentId })
          : api.server.getConfig()
      ).catch(() => undefined);
      const defaultModelSelection = resolveDefaultProviderModelSelection(
        config?.providers ?? [],
        null,
      );
      const command: OrchestrationCommand = {
        type: "project.create",
        commandId: newCommandId(),
        projectId,
        title: title ?? cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? cwd,
        workspaceRoot: cwd,
        ...(defaultModelSelection ? { defaultModelSelection } : {}),
        createdAt: new Date().toISOString(),
      };
      if (transport) {
        await transport.request(ORCHESTRATION_WS_METHODS.dispatchCommand, {
          environmentId,
          command,
        });
      } else {
        await api.orchestration.dispatchCommand(command);
      }
      return await waitForRegisteredProject(projectId, true);
    } finally {
      pendingProjectIds.delete(projectId);
    }
  })();
  registrations.set(key, work);
  void work
    .finally(() => {
      if (registrations.get(key) === work) registrations.delete(key);
    })
    .catch(() => undefined);
  return work;
}
