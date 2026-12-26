import { AssetDocumentContext } from "./AssetDocumentContext";
import { resolveChatAssetTarget } from "../lib/chatAssetTarget";
import { AssetImageGallery, type AssetGalleryState } from "./AssetImageGallery";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectIssueAssetUrlInput } from "@t3tools/contracts";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { useStore } from "../store";
import { useThreadSummaries } from "../threadSelectors";
import { readNativeApi } from "../nativeApi";
import { getServerHttpOrigin } from "../lib/serverHttpOrigin";
import { useAppSettingsSelector } from "../appSettings";
import { chatAssetQueryKeys } from "../lib/chatAssetQueryKeys";
import { useWatchedWorkspacePaths } from "../lib/workspaceWatch";
import { isHomeRelativePath } from "@t3tools/shared/path";

type ImageGrant = {
  url: string;
  expiresAt: number;
  fileRevision?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
};
/** URL schemes other than `https:` and `file:` (http, data, blob, …) never resolve to a file. */
const isUnsupportedImageScheme = (src: string) =>
  /^[a-z][a-z0-9+.-]*:/iu.test(src) && !/^file:/iu.test(src) && !/^[a-z]:[\\/]/iu.test(src);
type Identity = ProjectIssueAssetUrlInput["identity"];
const batches = new Map<
  string,
  Array<{ path: string; resolve: (value: ImageGrant) => void; reject: (error: unknown) => void }>
>();
function issueImage(identity: Identity, path: string): Promise<ImageGrant> {
  const key = JSON.stringify(identity);
  return new Promise((resolve, reject) => {
    const batch = batches.get(key);
    if (batch) {
      batch.push({ path, resolve, reject });
      return;
    }
    const pending = [{ path, resolve, reject }];
    batches.set(key, pending);
    queueMicrotask(async () => {
      batches.delete(key);
      try {
        const api = readNativeApi();
        if (!api) throw new Error("Disconnected");
        for (let offset = 0; offset < pending.length; offset += 100) {
          const entries = pending.slice(offset, offset + 100);
          const urls = await api.projects.issueAssetUrl({
            identity,
            files: entries.map((entry) => ({ relativePath: entry.path, grant: "file" })),
          });
          entries.forEach((entry, index) => {
            if (urls[index])
              entry.resolve({ ...urls[index], url: `${getServerHttpOrigin()}${urls[index].url}` });
            else entry.reject(new Error("Image unavailable"));
          });
        }
      } catch (error) {
        pending.forEach((entry) => entry.reject(error));
      }
    });
  });
}
export function ChatAssetImage({
  src,
  alt,
  cwd,
}: {
  src: string;
  alt: string;
  cwd: string | undefined;
}) {
  const loadRemoteImagesInChat = useAppSettingsSelector(
    (settings) => settings.loadRemoteImagesInChat,
  );
  const documentContext = useContext(AssetDocumentContext);
  const projects = useStore((state) => state.projects);
  // Summaries keep worktree paths without changing on every streaming delta.
  const threads = useThreadSummaries();
  const anchor = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [gallery, setGallery] = useState<AssetGalleryState | null>(null);
  const [failedUrl, setFailedUrl] = useState<string>();
  useEffect(() => {
    if (!anchor.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(anchor.current);
    return () => observer.disconnect();
  }, []);
  const remote = /^https:\/\//iu.test(src);
  const workspaceTarget = useMemo(
    () => (visible && !remote ? resolveChatAssetTarget(src, cwd, projects, threads) : undefined),
    [cwd, projects, remote, src, threads, visible],
  );
  let target = workspaceTarget;
  if (visible && !remote && documentContext && !/^(?:[a-z]+:|[\\/])/iu.test(src)) {
    try {
      const documentUrl = new URL(documentContext.relativePath, "https://asset.invalid/");
      const resolved = new URL(src, documentUrl);
      if (resolved.origin === documentUrl.origin)
        target = {
          identity: documentContext.identity,
          path: decodeURIComponent(resolved.pathname.slice(1)),
        };
    } catch {
      /* Invalid relative media stays unavailable. */
    }
  }
  const identity = target?.identity;
  const targetCwd =
    identity?.kind === "project"
      ? projects.find((project) => project.id === identity.projectId)?.cwd
      : identity?.kind === "thread"
        ? (threadWorkspaceCwd(
            threads.find((thread) => thread.id === identity.threadId),
            undefined,
          ) ?? cwd)
        : undefined;
  const queryClient = useQueryClient();
  const grant = useQuery({
    queryKey: [...chatAssetQueryKeys.file(targetCwd, target?.path), identity],
    queryFn: async ({ queryKey }) => {
      const previous = queryClient.getQueryData<ImageGrant>(queryKey);
      const next = await issueImage(target!.identity, target!.path);
      return previous &&
        previous.url !== failedUrl &&
        previous.expiresAt > Date.now() + 5 * 60_000 &&
        next.fileRevision !== undefined &&
        next.fileRevision === previous.fileRevision
        ? previous
        : next;
    },
    enabled: visible && !!target,
    staleTime: 25 * 60 * 1000,
    refetchInterval: visible ? 25 * 60 * 1000 : false,
  });
  // A successful grant proves the path is contained and has no symlink segments.
  const watchPath =
    target &&
    grant.data &&
    !isHomeRelativePath(target.path) &&
    !target.path.split(/[\\/]/).some((segment) => segment.toLowerCase() === ".git")
      ? target.path
      : null;
  useWatchedWorkspacePaths(targetCwd, watchPath ? [watchPath] : [], []);
  const url = remote ? (loadRemoteImagesInChat ? src : undefined) : grant.data?.url;
  const error =
    visible && !remote && !target
      ? isUnsupportedImageScheme(src)
        ? "Unsupported image source"
        : "Image outside available directories"
      : // A failed background refresh keeps the previous grant, and its loaded image stays.
        (grant.isError && !url) || (url && failedUrl === url)
        ? "Image unavailable"
        : undefined;
  return (
    <span ref={anchor} className="inline-block min-h-12 min-w-24 max-w-full">
      {visible && url && !error ? (
        <button
          type="button"
          aria-label={`Preview ${alt || "image"}`}
          onClick={() => {
            const container = anchor.current?.closest(".chat-markdown");
            const images = container
              ? Array.from(
                  container.querySelectorAll<HTMLImageElement>("img[data-chat-asset]"),
                ).map((image) => ({
                  src: image.src,
                  name: image.alt,
                  path: image.dataset.assetPath,
                }))
              : [{ src: url, name: alt, path: target?.path }];
            setGallery({
              images,
              index: Math.max(
                0,
                images.findIndex((image) => image.src === url),
              ),
            });
          }}
        >
          <img
            data-chat-asset
            data-asset-path={target?.path}
            src={url}
            alt={alt}
            width={grant.data?.width}
            height={grant.data?.height}
            style={
              grant.data?.width && grant.data.height
                ? { aspectRatio: `${grant.data.width}/${grant.data.height}` }
                : undefined
            }
            loading="lazy"
            onError={() => setFailedUrl(url)}
            referrerPolicy="no-referrer"
            className="max-h-96 max-w-full rounded object-contain"
          />
        </button>
      ) : (
        // Only failures are announced: every offscreen placeholder starts out loading, and
        // a live region per image would flood screen readers.
        <span className="text-muted-foreground" role={error ? "alert" : undefined}>
          {alt || "Image"}
          {remote && !loadRemoteImagesInChat
            ? " (remote images disabled)"
            : error
              ? " (" + error + ")"
              : " (loading…)"}
        </span>
      )}
      {gallery && (
        <AssetImageGallery
          gallery={gallery}
          onChange={setGallery}
          onClose={() => setGallery(null)}
        />
      )}
    </span>
  );
}
