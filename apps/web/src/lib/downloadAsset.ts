import type { NativeApi, ProjectId, ProjectIssueAssetUrlInput, ThreadId } from "@t3tools/contracts";
import { threadWorkspaceCwd, type WorkspaceProject } from "@t3tools/shared/threadWorkspace";
import { getServerHttpOrigin } from "./serverHttpOrigin";

/** Download from a blob URL so a cross-origin asset can never navigate the app window. */
export async function downloadAsset(src: string, name: string): Promise<void> {
  const response = await fetch(src);
  if (!response.ok) throw new Error("The file could not be downloaded.");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
export function workspaceDownloadIdentity(
  cwd: string | null | undefined,
  threadId: ThreadId | undefined,
  project: (WorkspaceProject & { id: ProjectId }) | null | undefined,
): ProjectIssueAssetUrlInput["identity"] | null {
  if (!cwd) return null;
  if (threadId) return { kind: "thread", threadId };
  if (project && threadWorkspaceCwd(null, project) === cwd) {
    return { kind: "project", projectId: project.id };
  }
  return null;
}

export async function prepareWorkspaceDownload(
  api: NativeApi,
  identity: ProjectIssueAssetUrlInput["identity"],
  relativePath: string,
): Promise<(() => void) | null> {
  const [asset] = await api.projects.issueAssetUrl({
    identity,
    files: [{ relativePath, grant: "download" }],
  });
  if (!asset) return null;
  const url = `${getServerHttpOrigin()}${asset.url}`;
  return () => {
    // Keep an expired capability or failed request from navigating the app.
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.sandbox.add("allow-downloads");
    frame.referrerPolicy = "no-referrer";
    frame.src = url;
    frame.addEventListener("load", () => frame.remove(), { once: true });
    document.body.append(frame);
    // Successful attachment responses need not fire a frame load event.
    window.setTimeout(() => frame.remove(), 60_000);
  };
}

export async function downloadWorkspaceFile(
  ...args: Parameters<typeof prepareWorkspaceDownload>
): Promise<void> {
  const download = await prepareWorkspaceDownload(...args);
  if (!download) throw new Error("The file could not be downloaded.");
  download();
}
