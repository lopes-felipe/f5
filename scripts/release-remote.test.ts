import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const state = vi.hoisted(() => ({
  posts: 0,
  pages: 0,
  ambiguous: false,
  refused: false,
  found: false,
  args: [] as string[],
  release: {
    id: 42,
    draft: true,
    prerelease: true,
    tag_name: "v0.1.2-beta.6",
    target_commitish: "a".repeat(40),
    assets: [],
  },
}));
const source = "a".repeat(40);
vi.mock("./release/release-github.ts", () => ({
  repository: "fixture/release",
  gh: (args: string[]) => {
    state.posts++;
    state.args = args;
    if (state.ambiguous) throw new Error("ECONNRESET");
    if (state.refused)
      throw Object.assign(new Error("gh: Resource not accessible by integration (HTTP 403)"), {
        stdout:
          "HTTP/2.0 403 Forbidden\r\nX-Accepted-Github-Permissions: contents=write; workflows=write\r\n" +
          'X-Github-Request-Id: ABCD:1234\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
      });
    return (
      "HTTP/2.0 201 Created\r\nX-Github-Request-Id: ABCD:1234\r\n\r\n" +
      JSON.stringify(state.release)
    );
  },
  pages: () => {
    state.pages++;
    return state.found ? [state.release] : [];
  },
}));
import { createDraft } from "./release/release-remote.ts";
const notes = join(mkdtempSync(join(tmpdir(), "f5-draft-test-")), "notes.md");
writeFileSync(notes, "Fixture release notes\n");
beforeEach(() => {
  state.posts = state.pages = 0;
  state.ambiguous = state.found = state.refused = false;
  state.release.id = 42;
  state.release.draft = true;
  state.release.target_commitish = source;
});
afterEach(() => vi.useRealTimers());
it("uses the creation response even when listings have not caught up", async () => {
  const release = await createDraft(state.release.tag_name, true, notes, source);
  expect(release.id).toBe(42);
  expect(state.posts).toBe(1);
  expect(state.pages).toBe(0);
});
it("names the source commit so the draft needs no tag", async () => {
  await createDraft(state.release.tag_name, true, notes, source);
  expect(state.args).toContain("target_commitish=" + source);
  expect(state.args).toContain("--include");
});
it("logs the permissions GitHub accepts when it refuses the draft, without retrying", async () => {
  state.refused = true;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(createDraft(state.release.tag_name, true, notes, source)).rejects.toThrow(
    "HTTP 403",
  );
  expect(log).toHaveBeenCalledWith(
    "Draft creation response: 403 Forbidden; X-Accepted-GitHub-Permissions: " +
      "contents=write; workflows=write; X-GitHub-Request-Id: ABCD:1234",
  );
  expect(state.posts).toBe(1);
  expect(state.pages).toBe(0);
  log.mockRestore();
});
it("discovers one ambiguous creation without issuing another POST", async () => {
  vi.useFakeTimers();
  state.ambiguous = state.found = true;
  const result = createDraft(state.release.tag_name, true, notes, source);
  await vi.advanceTimersByTimeAsync(5000);
  expect((await result).id).toBe(42);
  expect(state.posts).toBe(1);
  expect(state.pages).toBe(1);
});
it("rejects a mismatched release identity", async () => {
  await expect(createDraft("v9.9.9", true, notes, source)).rejects.toThrow("different identity");
});
it("rejects a draft that names another source commit", async () => {
  state.release.target_commitish = "b".repeat(40);
  await expect(createDraft(state.release.tag_name, true, notes, source)).rejects.toThrow(
    "different identity",
  );
});
