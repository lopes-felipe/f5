import { readNativeApi } from "../nativeApi";
import { isHomeRelativePath } from "@t3tools/shared/path";
import { toastManager } from "../components/ui/toast";
import { desktopIpcErrorMessage } from "./desktopIpcError";
import { resolveFilePreviewTarget } from "./filePreviewTarget";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { useStore } from "../store";
import { localPathBridge } from "../localPathBridge";

export async function revealFile(
  filePath: string,
  workspaceRoot: string | undefined,
  context: { projectId: ProjectId; threadId: ThreadId },
): Promise<void> {
  try {
    const api = readNativeApi();
    if (!api) throw new Error("File manager is unavailable.");
    const target = resolveFilePreviewTarget(filePath, workspaceRoot);
    if (!target) throw new Error("Unable to resolve the local file path.");
    const environmentId =
      useStore.getState().projects.find((project) => project.id === context.projectId)
        ?.environmentId ?? "local";
    const localPath = localPathBridge(
      { environmentId, path: `${target.cwd.replace(/[\\/]$/u, "")}/${target.relativePath}` },
      (path) => path,
    );
    if (
      !isHomeRelativePath(filePath) &&
      typeof window !== "undefined" &&
      window.desktopBridge?.revealFile
    ) {
      await window.desktopBridge.revealFile(localPath);
      return;
    }
    await api.shell.revealInFileManager({
      ...context,
      ...(target.readOnly ? { cwd: target.cwd } : {}),
      relativePath: target.relativePath,
      kind: "file",
    });
  } catch (error) {
    toastManager.add({
      type: "error",
      title: "Unable to reveal file",
      description: `${filePath}: ${desktopIpcErrorMessage(error, "An error occurred.")}`,
    });
  }
}
