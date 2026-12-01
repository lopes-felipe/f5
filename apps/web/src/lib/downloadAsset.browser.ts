import { afterEach, expect, it, vi } from "vitest";
import { ProjectId, ThreadId, type NativeApi } from "@t3tools/contracts";
import { downloadAsset, downloadWorkspaceFile, workspaceDownloadIdentity } from "./downloadAsset";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("downloads the bytes from a file capability for the active thread", async () => {
  const identity = { kind: "thread" as const, threadId: ThreadId.make("worktree-thread") };
  const issueAssetUrl = vi
    .fn()
    .mockResolvedValue([{ url: "/api/workspace-assets/grant/data.csv" }]);
  const api = { projects: { issueAssetUrl } } as unknown as NativeApi;
  const fetchFile = vi.fn().mockResolvedValue(new Response("name,value\nitem,1"));
  vi.stubGlobal("fetch", fetchFile);
  const append = vi.spyOn(document.body, "append").mockImplementation(() => {});

  await downloadWorkspaceFile(api, identity, "exports/data.csv");

  expect(issueAssetUrl).toHaveBeenCalledWith({
    identity,
    files: [{ relativePath: "exports/data.csv", grant: "download" }],
  });
  expect(fetchFile).not.toHaveBeenCalled();
  const frame = append.mock.calls[0]?.[0] as HTMLIFrameElement;
  expect(frame.src).toBe(`${location.origin}/api/workspace-assets/grant/data.csv`);
  expect([...frame.sandbox]).toEqual(["allow-downloads"]);
});

it("does not authorize a draft worktree's path against the project checkout", () => {
  const project = { id: ProjectId.make("project"), cwd: "/checkout" };
  expect(workspaceDownloadIdentity("/draft-worktree", undefined, project)).toBeNull();
  expect(workspaceDownloadIdentity("/checkout", undefined, project)).toEqual({
    kind: "project",
    projectId: project.id,
  });
});
it("downloads a cross-origin inline asset through a blob instead of navigating to its HTTP URL", async () => {
  const clicks: { href: string; name: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, name: this.download });
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response("PDF content", { headers: { "content-type": "application/pdf" } }),
    ),
  );
  await downloadAsset("http://127.0.0.1:9999/file.pdf", "file.pdf");
  expect(clicks).toEqual([{ href: expect.stringMatching(/^blob:/), name: "file.pdf" }]);
  expect(document.querySelector('a[download="file.pdf"]')).toBeNull();
});
