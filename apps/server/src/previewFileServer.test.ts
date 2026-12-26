import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { makeWorkspaceAssetAuthorizer } from "./WorkspaceAssetAuthorizer";
import { makePreviewFileServer } from "./previewFileServer";
import { activeHtmlGrantProof } from "@t3tools/shared/activeHtmlGrant";

function fetchPreview(
  value: string | URL,
  options: { host?: string; method?: string; fetchSite?: string; revoke?: string } = {},
) {
  const url = new URL(value);
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders }>(
    (resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: url.port,
          path: url.pathname,
          method: options.method ?? "GET",
          headers: {
            Host: options.host ?? url.host,
            ...(options.fetchSite ? { "Sec-Fetch-Site": options.fetchSite } : {}),
            ...(options.revoke ? { "X-F5-Preview-Revoke": options.revoke } : {}),
          },
        },
        (response) => {
          response.resume();
          response.once("end", () =>
            resolve({ status: response.statusCode, headers: response.headers }),
          );
          response.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end();
    },
  );
}

it("serves an explicit active document on its own origin and contains sibling access", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "f5-active-preview-"));
  const key = "test-preview-key";
  const server = makePreviewFileServer(
    makeWorkspaceAssetAuthorizer({ resolveProjectWorkspaceRoot: async () => root }),
    key,
  );
  try {
    await mkdir(path.join(root, "public"));
    await writeFile(path.join(root, "public/index.html"), '<script src="app.js"></script>');
    await writeFile(path.join(root, "public/app.js"), 'document.title="preview"');
    await writeFile(path.join(root, "public/.env"), "secret");
    await writeFile(path.join(root, "outside.json"), "private");
    const url = await server.issue({ kind: "project", projectId: "test" }, "./public/index.html");
    const folderUrl = await server.issue(
      { kind: "project", projectId: "test" },
      "public/index.html",
      true,
    );
    expect(new URL(url).hostname).toMatch(/^[a-f0-9]{32}\.localhost$/u);
    expect(new URL(url).origin).not.toBe(new URL(folderUrl).origin);
    const response = await fetchPreview(url);
    expect(response.status).toBe(200);
    // Scripts run, but network access is confined to the preview origin.
    const csp = response.headers["content-security-policy"] ?? "";
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain("sandbox");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect((await fetchPreview(url, { host: new URL(folderUrl).host })).status).toBe(403);
    expect((await fetchPreview(new URL("app.js", url))).status).toBe(403);
    expect((await fetchPreview(new URL("app.js", folderUrl))).status).toBe(200);
    expect(
      (await fetchPreview(new URL("app.js", folderUrl), { fetchSite: "cross-site" })).status,
    ).toBe(403);
    expect((await fetchPreview(new URL(".env", folderUrl))).status).toBe(403);
    expect((await fetchPreview(new URL("../outside.json", folderUrl))).status).toBe(403);
    expect((await fetchPreview(url, { method: "POST" })).status).toBe(405);
    expect((await fetchPreview(url, { method: "DELETE" })).status).toBe(403);
    expect(
      (
        await fetchPreview(url, {
          method: "DELETE",
          revoke: activeHtmlGrantProof(key, "revoke", folderUrl),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetchPreview(url, {
          method: "DELETE",
          revoke: activeHtmlGrantProof(key, "revoke", url),
        })
      ).status,
    ).toBe(204);
    expect((await fetchPreview(url)).status).toBe(404);
    server.revokeProject("test");
    expect((await fetchPreview(folderUrl)).status).toBe(404);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
