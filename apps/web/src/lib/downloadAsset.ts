import type { NativeApi, ProjectIssueAssetUrlInput } from "@t3tools/contracts";
import { sanitizeDownloadFilename } from "@t3tools/shared/downloadFilename";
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
export async function downloadWorkspaceFile(
  api: NativeApi,
  identity: ProjectIssueAssetUrlInput["identity"],
  relativePath: string,
): Promise<void> {
  const [asset] = await api.projects.issueAssetUrl({
    identity,
    files: [{ relativePath, grant: "file" }],
  });
  if (!asset) throw new Error("The file could not be downloaded.");
  const filename = sanitizeDownloadFilename(relativePath.split(/[\\/]/u).at(-1) ?? "", "file");
  await downloadAsset(`${getServerHttpOrigin()}${asset.url}`, filename);
}
