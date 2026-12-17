import { AssetDocumentContext } from "./AssetDocumentContext";
import { isHomeRelativePath } from "@t3tools/shared/path";
import { AssetTextView } from "./AssetTextView";
import { isElectron } from "../env";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import type { ProjectId, ThreadId, ProjectIssueAssetUrlInput } from "@t3tools/contracts";
import {
  filePreviewKind,
  officePreviewKind,
  type FilePreviewKind,
} from "@t3tools/shared/filePreview";
import { readNativeApi } from "../nativeApi";
import { getServerHttpOrigin } from "../lib/serverHttpOrigin";
import { downloadAsset } from "../lib/downloadAsset";
import { providerQueryKeys } from "../lib/providerQueryKeys";
import { useWatchedWorkspacePaths } from "../lib/workspaceWatch";
import { useThreadEnvironmentId } from "../environmentCapabilities";
import { useStore } from "../store";
const OfficeViewer = lazy(() => import("./files/OfficeViewer"));
const BinaryViewer = lazy(() => import("./files/BinaryViewer"));
const FontViewer = lazy(() => import("./files/FontViewer"));
const MermaidFileViewer = lazy(() => import("./files/MermaidFileViewer"));
const PreviewImage = lazy(() =>
  import("./files/PreviewImage").then((module) => ({ default: module.PreviewImage })),
);

export function workspaceMediaKind(
  name: string,
): Exclude<FilePreviewKind, "text" | "markdown" | "unsupported"> | "binary" | "table" | null {
  const kind = filePreviewKind({ name });
  if (kind === "text" && /\.(csv|tsv)$/iu.test(name)) return "table";
  if (kind === "text" || kind === "markdown") return null;
  if (kind === "unsupported")
    return /\.(7z|rar|exe|dll|bin|doc|xls|ppt)$/iu.test(name) ? "binary" : null;
  return kind;
}

function WorkspacePdfFrame({ url, name }: { url: string; name: string }) {
  const [src] = useState(url);
  return (
    <iframe
      title={name}
      src={src}
      referrerPolicy="no-referrer"
      className="min-h-96 flex-1 border-0"
    />
  );
}

function ActiveHtmlPreviewControls({
  identity,
  relativePath,
  onError,
}: {
  identity: ProjectIssueAssetUrlInput["identity"];
  relativePath: string;
  onError: (message: string) => void;
}) {
  const [includeFolder, setIncludeFolder] = useState(false);
  const directory = relativePath
    .replace(/\\/gu, "/")
    .replace(/[^/]+$/u, "")
    .replace(/\/$/u, "");
  return (
    <>
      {identity.kind !== "attachments" && (
        <label className="self-end text-xs">
          <input
            type="checkbox"
            checked={includeFolder}
            onChange={(event) => setIncludeFolder(event.currentTarget.checked)}
          />
          Allow preview scripts to read supported files in{" "}
          <code>{directory || "the workspace root"}</code>
        </label>
      )}
      <button
        className="self-end underline"
        onClick={() => {
          const api = readNativeApi();
          if (!api) return;
          void api.projects
            .openHtmlPreview({ identity, relativePath, includeFolder })
            .then((grant) => window.desktopBridge!.openActiveHtmlFilePreview!(grant))
            .catch((error: unknown) =>
              onError(error instanceof Error ? error.message : "Unable to open preview"),
            );
        }}
      >
        Open active preview
      </button>
    </>
  );
}

export function WorkspaceMediaView({
  name,
  projectId,
  threadId,
  identity,
  relativePath = name,
  cwd,
}: {
  name: string;
  projectId?: ProjectId;
  identity?: ProjectIssueAssetUrlInput["identity"];
  relativePath?: string;
  threadId?: ThreadId;
  cwd?: string | undefined;
}) {
  const kind = workspaceMediaKind(name) ?? "binary";
  const [source, setSource] = useState(false);
  const isMarkdown = /\.(md|markdown)$/iu.test(name);
  const isText = ["markdown", "text"].includes(filePreviewKind({ name }));
  const officeKind = officePreviewKind({ name });
  const [actualSize, setActualSize] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const pdf = kind === "pdf";
  const threadEnvironmentId = useThreadEnvironmentId(threadId);
  const projectEnvironmentId = useStore(
    (state) => state.projects.find((project) => project.id === projectId)?.environmentId,
  );
  const environmentId = threadId ? threadEnvironmentId : (projectEnvironmentId ?? "local");
  const assetIdentity =
    identity ??
    (threadId
      ? { kind: "thread" as const, threadId }
      : { kind: "project" as const, projectId: projectId! });
  const queryKey =
    pdf && cwd
      ? [
          ...providerQueryKeys.fileContent({ cwd, relativePath, environmentId }),
          "pdf-preview",
          assetIdentity,
        ]
      : ["workspace-media", environmentId, assetIdentity, relativePath, kind];
  useWatchedWorkspacePaths(
    environmentId === "local" && pdf && !isHomeRelativePath(relativePath) ? cwd : undefined,
    [relativePath],
    [],
  );
  const grant = useQuery({
    queryKey,
    queryFn: async () => {
      const api = readNativeApi();
      if (!api) throw new Error("Disconnected from server");
      const issueAsset = () =>
        api.projects.issueAssetUrl({
          identity: assetIdentity,
          files: [{ relativePath, grant: kind === "html" ? "html-document" : "file" }],
        });
      let [asset] = await issueAsset();
      if (pdf && !asset) {
        // Atomic replacement and transient per-file read failures can briefly
        // make an open PDF unavailable. Confirm before replacing the frame.
        await new Promise((resolve) => setTimeout(resolve, 150));
        [asset] = await issueAsset();
      }
      if (!asset) return null;
      return {
        url: `${getServerHttpOrigin()}${asset.url}`,
        fileRevision: asset.fileRevision,
      };
    },
    staleTime: 25 * 60 * 1000,
    refetchInterval: 25 * 60 * 1000,
  });
  if (grant.data === null || (grant.isError && (!pdf || !grant.data)))
    return (
      <div role="alert" className="p-4">
        Unable to open this file. <button onClick={() => void grant.refetch()}>Retry</button>
      </div>
    );
  if (!grant.data) return <div className="p-4">Loading file…</div>;
  const { url, fileRevision } = grant.data;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2">
      <button
        className="self-end underline"
        disabled={downloading}
        onClick={() => {
          setDownloading(true);
          setActionError(null);
          void downloadAsset(url, name)
            .catch((error: unknown) =>
              setActionError(error instanceof Error ? error.message : "Download failed."),
            )
            .finally(() => setDownloading(false));
        }}
      >
        {downloading ? "Downloading…" : "Download " + name}
      </button>
      <Suspense fallback={<p role="status">Loading preview…</p>}>
        {officeKind && <OfficeViewer key={url} src={url} name={name} kind={officeKind} />}
        {(kind === "archive" || kind === "sqlite") && (
          <BinaryViewer key={url} src={url} name={name} kind={kind} />
        )}
        {kind === "font" && <FontViewer key={url} src={url} name={name} />}
        {kind === "mermaid" && <MermaidFileViewer key={url} src={url} />}
      </Suspense>
      {actionError && <p role="alert">{actionError}</p>}
      {kind === "html" && isElectron && window.desktopBridge?.openActiveHtmlFilePreview && (
        <ActiveHtmlPreviewControls
          key={JSON.stringify([assetIdentity, cwd, relativePath])}
          identity={assetIdentity}
          relativePath={relativePath}
          onError={setActionError}
        />
      )}
      {identity?.kind === "attachments" && (kind === "html" || isMarkdown) && (
        <button className="self-end underline" onClick={() => setSource(!source)}>
          {source ? "Preview" : "Source"}
        </button>
      )}
      {(isText || (kind === "html" && source)) && (
        <AssetDocumentContext.Provider
          value={{
            identity:
              identity ??
              (threadId
                ? { kind: "thread", threadId }
                : { kind: "project", projectId: projectId! }),
            relativePath,
          }}
        >
          <AssetTextView url={url} name={name} markdown={isMarkdown && !source} />
        </AssetDocumentContext.Provider>
      )}
      {kind === "binary" && !isText && (
        <div className="p-4">
          <p>Binary file</p>
          {isElectron && environmentId === "local" && projectId && threadId && (
            <button
              className="ml-3 underline"
              onClick={() => {
                void readNativeApi()
                  ?.shell.revealInFileManager({
                    projectId,
                    threadId,
                    relativePath,
                    kind: "file",
                  })
                  .catch((error: unknown) =>
                    setActionError(
                      error instanceof Error ? error.message : "Unable to reveal file",
                    ),
                  );
              }}
            >
              Reveal
            </button>
          )}
        </div>
      )}

      {kind === "image" && (
        <>
          <button className="self-end" onClick={() => setActualSize(!actualSize)}>
            {actualSize ? "Fit" : "Actual size"}
          </button>
          {/\.(heic|heif|tif|tiff)$/iu.test(name) ? (
            <Suspense fallback={<p>Decoding image…</p>}>
              <PreviewImage key={url} name={name} src={url} />
            </Suspense>
          ) : (
            <img
              alt={name}
              src={url}
              referrerPolicy="no-referrer"
              className={
                actualSize ? "max-w-none self-start" : "max-h-full max-w-full object-contain"
              }
            />
          )}
        </>
      )}
      {kind === "html" && !source && (
        <iframe
          title={name}
          src={url}
          sandbox=""
          referrerPolicy="no-referrer"
          className="min-h-96 flex-1 border-0"
        />
      )}
      {pdf && (
        <WorkspacePdfFrame
          key={JSON.stringify([queryKey, fileRevision ?? url])}
          name={name}
          url={url}
        />
      )}
      {kind === "video" && (
        <video key={name} src={url} controls preload="metadata" className="max-h-full" />
      )}
      {kind === "audio" && <audio src={url} controls preload="metadata" />}
    </div>
  );
}
