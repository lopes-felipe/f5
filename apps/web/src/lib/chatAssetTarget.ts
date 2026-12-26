import type { ProjectId, ThreadId, ProjectIssueAssetUrlInput } from "@t3tools/contracts";
import { isNetworkPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { savedAttachmentFilename } from "@t3tools/shared/savedAttachmentPath";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { safeDecodeLocalPath } from "../local-paths";

/** Tool output normally contains literal filesystem paths. Preserve file URI inputs. */
export function viewedImageAssetSource(path: string): string {
  return /^file:/iu.test(path) ? path : path.replace(/[%#?]/g, encodeURIComponent);
}

export function resolveChatAssetTarget(
  src: string,
  cwd: string | undefined,
  projects: ReadonlyArray<{ id: ProjectId; cwd: string; kind?: string | undefined }>,
  threads: ReadonlyArray<{
    id: ThreadId;
    worktreePath: string | null;
    scratchPath?: string | null | undefined;
  }>,
): { identity: ProjectIssueAssetUrlInput["identity"]; path: string } | undefined {
  const decoded = safeDecodeLocalPath(src);
  if (isNetworkPath(decoded)) {
    const relative = workspaceRelativeFilePath(decoded, cwd);
    if (relative === null) return;
    const thread = threads.find((thread) => threadWorkspaceCwd(thread, undefined) === cwd);
    const project = projects.find((project) => !isScratchProject(project) && project.cwd === cwd);
    const identity = thread
      ? { kind: "thread" as const, threadId: thread.id }
      : project
        ? { kind: "project" as const, projectId: project.id }
        : undefined;
    return identity ? { identity, path: relative } : undefined;
  }
  if (
    !cwd ||
    src.startsWith("//") ||
    (/^[a-z]+:/iu.test(src) && !/^file:/iu.test(src) && !/^[a-z]:[\\/]/iu.test(src))
  )
    return;
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/$/u, "");
  try {
    const base = normalize(cwd);
    const url = new URL(
      normalize(src).replace(/^([a-z]):\//iu, "file:///$1:/"),
      `file://${base.startsWith("/") ? "" : "/"}${base}/`,
    );
    if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return;
    const absolute = decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/iu, "$1");
    const roots = [
      ...threads.flatMap((thread) => {
        const root = threadWorkspaceCwd(thread, undefined);
        return root
          ? [
              {
                root: normalize(root),
                identity: { kind: "thread" as const, threadId: thread.id },
              },
            ]
          : [];
      }),
      ...projects
        .filter((project) => !isScratchProject(project))
        .map((project) => ({
          root: normalize(project.cwd),
          identity: { kind: "project" as const, projectId: project.id },
        })),
    ].sort((a, b) => b.root.length - a.root.length);
    const target = roots.find(({ root }) =>
      /^[a-z]:/iu.test(root)
        ? absolute.toLowerCase().startsWith(`${root.toLowerCase()}/`)
        : absolute.startsWith(`${root}/`),
    );
    if (target) return { identity: target.identity, path: absolute.slice(target.root.length + 1) };
    // Provider attachment context contains saved absolute paths. Only opaque attachment
    // filenames are eligible for this fallback; the server still confines the read.
    const attachment = savedAttachmentFilename(absolute);
    if (attachment) return { identity: { kind: "attachments" }, path: attachment };
  } catch {
    /* Invalid or remote paths have no local capability. */
  }
}
