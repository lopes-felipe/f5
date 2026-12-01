import "../index.css";

import {
  LOCAL_ENVIRONMENT_ID,
  ProjectId,
  ThreadId,
  type NativeApi,
  type ProjectEntry,
  type ProjectListEntriesResult,
} from "@t3tools/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { useRightPanelStore } from "../rightPanelStore";

import FileBrowserPanel from "./FileBrowserPanel";
import { registerComposerFileMentionInserter } from "./composerFileMentionInsertion";
import {
  F5_FILE_MENTION_MIME,
  parseFileTreeDragMentionPayload,
  workspaceIdentityForRoot,
} from "./fileTreeDragMention";

const PROJECT_ID = ProjectId.makeUnsafe("project-file-browser");
const THREAD_ID = ThreadId.makeUnsafe("thread-file-browser");

const { nativeApiRef } = vi.hoisted(() => ({
  nativeApiRef: {
    current: undefined as NativeApi | undefined,
  },
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => {
    if (!nativeApiRef.current) {
      throw new Error("Native API not found");
    }
    return nativeApiRef.current;
  },
  readNativeApi: () => nativeApiRef.current,
}));

const listDirectory = vi.fn();
const searchEntries = vi.fn();
const showContextMenu = vi.fn();

const TREE_ENTRIES: ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "src/components", kind: "directory", parentPath: "src" },
  { path: "src/components/FileBrowserPanel.tsx", kind: "file", parentPath: "src/components" },
  { path: "src/App.tsx", kind: "file", parentPath: "src" },
  { path: "README.md", kind: "file" },
];

function listResult(entries: ProjectEntry[] = TREE_ENTRIES): ProjectListEntriesResult {
  return {
    entries,
    truncated: false,
    totalEntries: entries.length,
  };
}

async function renderPanel(
  options: { cwd?: string | null; entryLimit?: number; heightPx?: number } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  const onOpenFile = vi.fn();
  const cwd = options.cwd === undefined ? "/repo/project" : options.cwd;
  const panel = (
    <QueryClientProvider client={queryClient}>
      <FileBrowserPanel
        cwd={cwd}
        projectId={PROJECT_ID}
        threadId={THREAD_ID}
        workspaceIdentity={cwd ? workspaceIdentityForRoot(PROJECT_ID, cwd) : null}
        projectName="Project"
        entryLimit={options.entryLimit ?? 5_000}
        onOpenFile={onOpenFile}
      />
    </QueryClientProvider>
  );
  const screen = await render(
    options.heightPx === undefined ? (
      panel
    ) : (
      <div style={{ height: options.heightPx, display: "flex", flexDirection: "column" }}>
        {panel}
      </div>
    ),
  );
  return {
    queryClient,
    onOpenFile,
    cleanup: async () => {
      await screen.unmount();
      queryClient.clear();
    },
  };
}

async function pressSearchInputKey(key: string) {
  await page.getByPlaceholder("Search files").click();
  await userEvent.keyboard(`{${key}}`);
}

function dispatchSearchInputKeyDown(key: string) {
  page
    .getByPlaceholder("Search files")
    .element()
    .dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
}

async function searchFor(query: string) {
  await page.getByPlaceholder("Search files").fill(query);
  await vi.waitFor(
    () => {
      expect(searchEntries).toHaveBeenCalledWith({
        cwd: "/repo/project",
        environmentId: LOCAL_ENVIRONMENT_ID,
        query,
        limit: 100,
      });
    },
    { timeout: 3_000, interval: 16 },
  );
}

describe("FileBrowserPanel", () => {
  beforeEach(() => {
    listDirectory.mockImplementation(async ({ relativePath }: { relativePath: string }) =>
      listResult(TREE_ENTRIES.filter((entry) => (entry.parentPath ?? "") === relativePath)),
    );
    searchEntries.mockResolvedValue({ entries: [], truncated: false });
    nativeApiRef.current = {
      projects: {
        listDirectory,
        searchEntries,
      },
      contextMenu: { show: showContextMenu },
    } as unknown as NativeApi;
  });

  afterEach(() => {
    nativeApiRef.current = undefined;
    listDirectory.mockReset();
    searchEntries.mockReset();
    showContextMenu.mockReset();
    document.body.innerHTML = "";
  });

  it("renders tree entries from projects.listDirectory while the query is empty", async () => {
    const mounted = await renderPanel();
    try {
      await expect.element(page.getByText("src")).toBeInTheDocument();
      await expect.element(page.getByText("App.tsx")).toBeInTheDocument();

      expect(listDirectory).toHaveBeenCalledWith({
        cwd: "/repo/project",
        environmentId: LOCAL_ENVIRONMENT_ID,
        relativePath: "",
        includeIgnored: false,
        limit: 5_000,
      });
      expect(searchEntries).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps collapsed folders and invalidates open file content on refresh", async () => {
    const mounted = await renderPanel();
    const key = ["fileContent", "/repo/project", "src/App.tsx"];
    mounted.queryClient.setQueryData(key, { contents: "before" });
    try {
      await expect.element(page.getByText("App.tsx")).toBeInTheDocument();
      await page.getByText("src", { exact: true }).click();
      await expect.element(page.getByText("App.tsx")).not.toBeInTheDocument();
      listDirectory.mockResolvedValue(
        listResult([...TREE_ENTRIES, { path: "new.ts", kind: "file" }]),
      );
      await page.getByRole("button", { name: "Refresh workspace files" }).click();
      await expect.element(page.getByText("new.ts")).toBeInTheDocument();
      await expect.element(page.getByText("App.tsx")).not.toBeInTheDocument();
      expect(mounted.queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps other files usable when an expanded folder disappears during refresh", async () => {
    const mounted = await renderPanel();
    try {
      await expect.element(page.getByText("App.tsx")).toBeInTheDocument();
      listDirectory.mockImplementation(async ({ relativePath }: { relativePath: string }) => {
        if (relativePath.startsWith("src")) throw new Error("Folder no longer exists");
        return listResult([{ path: "README.md", kind: "file" }]);
      });
      await page.getByRole("button", { name: "Refresh workspace files" }).click();
      await expect.element(page.getByText("README.md", { exact: true })).toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Collapse folder" }).first())
        .toBeInTheDocument();
      await page.getByRole("button", { name: "Collapse folder" }).first().click();
      await page.getByText("README.md", { exact: true }).click();
      expect(mounted.onOpenFile).toHaveBeenCalledWith("README.md");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps stale root and expanded listings usable after refresh failure, with a local retry", async () => {
    const mounted = await renderPanel();
    try {
      await expect.element(page.getByText("README.md", { exact: true })).toBeInTheDocument();
      listDirectory.mockRejectedValue(
        new Error("Permission denied: workspace temporarily unavailable"),
      );
      await page.getByRole("button", { name: "Refresh workspace files" }).click();
      await expect.element(page.getByText("README.md", { exact: true })).toBeInTheDocument();
      await expect
        .element(page.getByRole("alert").first())
        .toHaveTextContent("Permission denied reading workspace root");
      await expect
        .element(page.getByRole("alert").first())
        .toHaveTextContent("last successful listing");
      await page.getByText("README.md", { exact: true }).click();
      expect(mounted.onOpenFile).toHaveBeenCalledWith("README.md");
      listDirectory.mockResolvedValue(listResult());
      await page.getByRole("button", { name: "Retry folder" }).first().click();
      await expect.element(page.getByText("README.md", { exact: true })).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows an unavailable state without listing files when cwd is missing", async () => {
    const mounted = await renderPanel({ cwd: null });
    try {
      await expect
        .element(page.getByText("Workspace files are unavailable for this thread."))
        .toBeInTheDocument();
      expect(
        Array.from(document.querySelectorAll("p")).some(
          (element) => element.textContent === "Unavailable",
        ),
      ).toBe(true);

      expect(listDirectory).not.toHaveBeenCalled();
      expect(searchEntries).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("passes the configured tree entry limit to projects.listDirectory", async () => {
    const mounted = await renderPanel({ entryLimit: 100_000 });
    try {
      await expect.element(page.getByText("src")).toBeInTheDocument();

      expect(listDirectory).toHaveBeenCalledWith({
        cwd: "/repo/project",
        environmentId: LOCAL_ENVIRONMENT_ID,
        relativePath: "",
        includeIgnored: false,
        limit: 100_000,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses projects.searchEntries for non-empty search and renders flat ranked results", async () => {
    searchEntries.mockImplementation(async ({ query }: { query: string }) =>
      query === "fuzzy"
        ? {
            entries: [
              { path: "packages/contracts/src/project.ts", kind: "file" },
              { path: "apps/web/src/components", kind: "directory" },
            ],
            truncated: true,
          }
        : { entries: [], truncated: false },
    );
    const mounted = await renderPanel();
    try {
      await searchFor("fuzzy");

      const bodyText = document.body.textContent ?? "";
      expect(bodyText.indexOf("project.ts")).toBeLessThan(bodyText.indexOf("components"));
      await expect.element(page.getByText("packages/contracts/src/project.ts")).toBeInTheDocument();
      await expect
        .element(page.getByText("More matches available. Refine your search."))
        .toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens file search results directly", async () => {
    searchEntries.mockResolvedValue({
      entries: [{ path: "src/components/FileBrowserPanel.tsx", kind: "file" }],
      truncated: false,
    });
    const mounted = await renderPanel();
    try {
      await searchFor("panel");
      await page.getByRole("button", { name: /FileBrowserPanel\.tsx/ }).click();

      expect(mounted.onOpenFile).toHaveBeenCalledWith("src/components/FileBrowserPanel.tsx");
    } finally {
      await mounted.cleanup();
    }
  });

  it("writes a relative-only f5 mention payload when dragging one file", async () => {
    const mounted = await renderPanel();
    try {
      await expect.element(page.getByText("README.md")).toBeInTheDocument();
      const transfer = new DataTransfer();
      page
        .getByRole("button", { name: /README\.md/ })
        .element()
        .dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }));

      expect(Array.from(transfer.types)).toContain(F5_FILE_MENTION_MIME);
      expect(parseFileTreeDragMentionPayload(transfer.getData(F5_FILE_MENTION_MIME))).toEqual({
        version: 1,
        projectId: PROJECT_ID,
        workspaceIdentity: workspaceIdentityForRoot(PROJECT_ID, "/repo/project"),
        relativePath: "README.md",
      });
      expect(transfer.getData(F5_FILE_MENTION_MIME)).not.toContain("/repo/project");
      expect(transfer.getData("text/plain")).toBe("@README.md ");
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers file actions and routes Add to chat through the active composer", async () => {
    showContextMenu.mockResolvedValue("add-to-chat");
    const insert = vi.fn(() => true);
    const unregister = registerComposerFileMentionInserter(THREAD_ID, insert);
    const mounted = await renderPanel();
    try {
      await expect.element(page.getByText("README.md")).toBeInTheDocument();
      page
        .getByRole("button", { name: /README\.md/ })
        .element()
        .dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 16,
            clientY: 24,
          }),
        );
      await vi.waitFor(() => expect(insert).toHaveBeenCalledWith("README.md"));
      expect(showContextMenu).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: "add-to-chat" }),
          expect.objectContaining({ id: "copy-path" }),
          expect.objectContaining({ id: "copy-relative-path" }),
          expect.objectContaining({ id: "open-in-editor" }),
          expect.objectContaining({ id: "reveal-in-file-manager" }),
        ]),
        { x: 16, y: 24 },
        { editorTarget: "/repo/project/README.md" },
      );
    } finally {
      unregister();
      await mounted.cleanup();
    }
  });

  it("opens a file result with Enter", async () => {
    searchEntries.mockResolvedValue({
      entries: [{ path: "README.md", kind: "file" }],
      truncated: false,
    });
    const mounted = await renderPanel();
    try {
      await searchFor("readme");
      await expect.element(page.getByRole("button", { name: /README\.md/ })).toBeInTheDocument();
      await pressSearchInputKey("Enter");

      await vi.waitFor(() => {
        expect(mounted.onOpenFile).toHaveBeenCalledWith("README.md");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("reveals the highlighted directory with Enter", async () => {
    searchEntries.mockResolvedValue({
      entries: [
        { path: "src/components", kind: "directory" },
        { path: "README.md", kind: "file" },
      ],
      truncated: false,
    });
    const mounted = await renderPanel();
    try {
      await searchFor("components");
      await expect.element(page.getByRole("button", { name: /components/ })).toBeInTheDocument();
      dispatchSearchInputKeyDown("ArrowDown");
      await vi.waitFor(() => {
        expect(
          page
            .getByRole("button", { name: /components/ })
            .element()
            .getAttribute("aria-selected"),
        ).toBe("true");
      });

      await pressSearchInputKey("Enter");

      await vi.waitFor(() => {
        expect((page.getByPlaceholder("Search files").element() as HTMLInputElement).value).toBe(
          "",
        );
      });
      await expect.element(page.getByText("FileBrowserPanel.tsx")).toBeInTheDocument();
      expect(mounted.onOpenFile).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("hides stale search results while the typed query is waiting for debounce", async () => {
    searchEntries.mockImplementation(async ({ query }: { query: string }) =>
      query === "old"
        ? {
            entries: [{ path: "docs/OldResult.md", kind: "file" }],
            truncated: false,
          }
        : {
            entries: [{ path: "docs/NewResult.md", kind: "file" }],
            truncated: false,
          },
    );
    const mounted = await renderPanel();
    try {
      await searchFor("old");
      await vi.waitFor(() => {
        expect(document.body.textContent ?? "").toContain("OldResult.md");
      });

      await page.getByPlaceholder("Search files").fill("new");

      await vi.waitFor(() => {
        expect(document.body.textContent ?? "").not.toContain("OldResult.md");
      });
      await searchFor("new");
      await vi.waitFor(() => {
        expect(document.body.textContent ?? "").toContain("NewResult.md");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("clears search on Escape and returns to tree mode", async () => {
    searchEntries.mockResolvedValue({
      entries: [{ path: "docs/OnlySearchResult.md", kind: "file" }],
      truncated: false,
    });
    const mounted = await renderPanel();
    try {
      await searchFor("only");
      await expect
        .element(page.getByRole("button", { name: /OnlySearchResult\.md/ }))
        .toBeInTheDocument();

      await pressSearchInputKey("Escape");

      await vi.waitFor(() => {
        expect((page.getByPlaceholder("Search files").element() as HTMLInputElement).value).toBe(
          "",
        );
      });
      await expect.element(page.getByText("App.tsx")).toBeInTheDocument();
      await vi.waitFor(() => {
        expect(document.body.textContent ?? "").not.toContain("OnlySearchResult.md");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("clears search and expands the directory when a directory result is clicked", async () => {
    searchEntries.mockResolvedValue({
      entries: [{ path: "src/components", kind: "directory" }],
      truncated: false,
    });
    const mounted = await renderPanel();
    try {
      await searchFor("components");
      await page.getByRole("button", { name: /components/ }).click();

      await vi.waitFor(() => {
        expect((page.getByPlaceholder("Search files").element() as HTMLInputElement).value).toBe(
          "",
        );
      });
      await expect.element(page.getByText("FileBrowserPanel.tsx")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("virtualizes 100,000 entries and reveals a row far below the viewport", async () => {
    const entries: ProjectEntry[] = Array.from({ length: 100_000 }, (_, index) => ({
      path: `file-${String(index).padStart(6, "0")}.ts`,
      kind: "file" as const,
    }));
    listDirectory.mockImplementation(async ({ relativePath }: { relativePath: string }) =>
      listResult(relativePath === "" ? entries : []),
    );
    const mounted = await renderPanel({ entryLimit: 100_000, heightPx: 400 });
    try {
      await expect.element(page.getByText("file-000000.ts")).toBeInTheDocument();
      const renderedRows = document.querySelectorAll("[data-file-browser-path]").length;
      expect(renderedRows).toBeGreaterThan(0);
      expect(renderedRows).toBeLessThan(200);
      expect(document.body.textContent).not.toContain("Show more entries");

      useRightPanelStore.getState().openDirectory(THREAD_ID, "file-090000.ts");
      await expect.element(page.getByText("file-090000.ts")).toBeInTheDocument();
      expect(document.querySelector('[data-file-browser-path="file-000000.ts"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });
});
