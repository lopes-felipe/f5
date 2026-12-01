import type {
  ContextMenuItem,
  NativeApi,
  ProjectEntry,
  ProjectId,
  ProjectIssueAssetUrlInput,
  ThreadId,
} from "@t3tools/contracts";

import { openInPreferredEditor } from "../editorPreferences";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { downloadWorkspaceFile } from "../lib/downloadAsset";
import { resolvePathLinkTarget } from "../terminal-links";
import { toastManager } from "./ui/toast";

type FileEntryAction =
  | "add-to-chat"
  | "copy-path"
  | "copy-relative-path"
  | "open-in-editor"
  | "download"
  | "reveal-in-file-manager";

export const FILE_ENTRY_CONTEXT_MENU_ITEMS: readonly ContextMenuItem<FileEntryAction>[] = [
  { id: "add-to-chat", label: "Add to chat" },
  { id: "copy-path", label: "Copy path" },
  { id: "copy-relative-path", label: "Copy relative path" },
  { id: "open-in-editor", label: "Open in editor" },
  { id: "download", label: "Download" },
  { id: "reveal-in-file-manager", label: "Reveal in file manager" },
];

export async function showFileEntryContextMenu(input: {
  api: NativeApi;
  cwd: string;
  projectId: ProjectId;
  threadId: ThreadId;
  downloadIdentity?: ProjectIssueAssetUrlInput["identity"] | null;
  entry: Pick<ProjectEntry, "kind" | "path">;
  position: { x: number; y: number };
  onAddToChat: (relativePath: string) => boolean;
}): Promise<void> {
  const absolutePath = resolvePathLinkTarget(input.entry.path, input.cwd);
  const items = FILE_ENTRY_CONTEXT_MENU_ITEMS.filter((item) => {
    if (item.id === "download") return input.entry.kind === "file" && input.downloadIdentity;
    if (item.id === "add-to-chat") return input.entry.kind === "file";
    return true;
  });
  const action = await input.api.contextMenu.show(items, input.position, {
    editorTarget: absolutePath,
  });
  if (action === null) return;

  try {
    switch (action) {
      case "add-to-chat":
        if (input.entry.kind !== "file" || !input.onAddToChat(input.entry.path)) {
          throw new Error("The chat composer is not ready to accept input.");
        }
        return;
      case "copy-path":
        await writeTextToClipboard(absolutePath);
        toastManager.add({ type: "success", title: "Path copied" });
        return;
      case "copy-relative-path":
        await writeTextToClipboard(input.entry.path);
        toastManager.add({ type: "success", title: "Relative path copied" });
        return;
      case "open-in-editor":
        await openInPreferredEditor(input.api, absolutePath);
        return;
      case "download":
        if (input.downloadIdentity && input.entry.kind === "file") {
          await downloadWorkspaceFile(input.api, input.downloadIdentity, input.entry.path);
        }
        return;
      case "reveal-in-file-manager":
        await input.api.shell.revealInFileManager({
          projectId: input.projectId,
          threadId: input.threadId,
          relativePath: input.entry.path,
          kind: input.entry.kind,
        });
        return;
    }
  } catch (error) {
    toastManager.add({
      type: "error",
      title: action === "add-to-chat" ? "Unable to add to chat" : "File action failed",
      description: error instanceof Error ? error.message : "Unknown file action error.",
    });
  }
}
