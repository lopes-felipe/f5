vi.mock("./lib/attachmentUploadQueue", () => ({
  attachmentSources: new WeakMap(),
  setAttachmentSource: (file: File) => file,
  uploadAttachment: vi.fn(async (_origin, threadId, file) => ({
    uploadId: crypto.randomUUID(),
    draftThreadId: threadId,
    name: file.name,
    kind: "image",
    mimeType: file.type,
    sizeBytes: file.size,
    contentHash: "test-hash",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  })),
}));
vi.mock("./lib/serverHttpOrigin", () => ({ getServerHttpOrigin: () => "http://localhost" }));
import { resetProtocolStateForTests, setServerBootstrap } from "./protocolState";
import { useContinuationLinks } from "./continuationLinks";
import { attachmentSources } from "./lib/attachmentUploadQueue";
import { findSnapshotContext } from "./lib/snapshotClipboard";
import { createComposerMention } from "./composer-editor-mentions";
import { serverBootstrapFixture } from "./test/serverBootstrap";
import { ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  exceedsThreadReferenceLimit,
  THREAD_REFERENCE_MAX_PER_MESSAGE,
} from "@t3tools/shared/threadReferences";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ComposerImageAttachment,
  getComposerReloadStatus,
  createDebouncedStorage,
  createDeferredStorage,
  flushComposerDraftPersistence,
  mergePersistedRecords,
  persistComposerAttachment,
  pruneOrphanedDraftThreads,
  clearPromotedDraftThreads,
  settleDraftThreadPromotion,
  resetComposerDraftBaseStorageForTesting,
  setComposerDraftBaseStorageForTesting,
  useComposerDraftStore,
} from "./composerDraftStore";
import type { ComposerImageProcessor, CompressComposerImageResult } from "./lib/imageCompression";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  insertInlineTerminalContextPlaceholder,
  type TerminalContextDraft,
} from "./lib/terminalContext";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeTerminalContext(input: {
  id: string;
  text?: string;
  terminalId?: string;
  terminalLabel?: string;
  lineStart?: number;
  lineEnd?: number;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.makeUnsafe("thread-dedupe"),
    terminalId: input.terminalId ?? "default",
    terminalLabel: input.terminalLabel ?? "Terminal 1",
    lineStart: input.lineStart ?? 4,
    lineEnd: input.lineEnd ?? 5,
    text: input.text ?? "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

async function waitForComposerDraftVerification(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("composerDraftStore addImages", () => {
  const threadId = ThreadId.makeUnsafe("thread-dedupe");
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("deduplicates identical images in one batch by file signature", () => {
    const first = makeImage({
      id: "img-1",
      previewUrl: "blob:first",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });
    const duplicate = makeImage({
      id: "img-2",
      previewUrl: "blob:duplicate",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });

    useComposerDraftStore.getState().addImages(threadId, [first, duplicate]);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft?.images.map((image) => image.id)).toEqual(["img-1"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:duplicate");
  });

  it("deduplicates against existing images across calls by file signature", () => {
    const first = makeImage({
      id: "img-a",
      previewUrl: "blob:a",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 777,
    });
    const duplicateLater = makeImage({
      id: "img-b",
      previewUrl: "blob:b",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 999,
    });

    useComposerDraftStore.getState().addImage(threadId, first);
    useComposerDraftStore.getState().addImage(threadId, duplicateLater);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft?.images.map((image) => image.id)).toEqual(["img-a"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("does not revoke blob URLs that are still used by an accepted duplicate image", () => {
    const first = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });
    const duplicateSameUrl = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });

    useComposerDraftStore.getState().addImages(threadId, [first, duplicateSameUrl]);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft?.images.map((image) => image.id)).toEqual(["img-shared"]);
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:shared");
  });
});

describe("composerDraftStore image imports", () => {
  const threadA = ThreadId.makeUnsafe("thread-import-a");
  const threadB = ThreadId.makeUnsafe("thread-import-b");
  let originalCreateObjectUrl: typeof URL.createObjectURL;
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let nextObjectUrl = 0;

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
      imageImportsByThreadId: {},
    });
    originalCreateObjectUrl = URL.createObjectURL;
    originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:import-${++nextObjectUrl}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    useComposerDraftStore.getState().clearThreadDraft(threadA);
    useComposerDraftStore.getState().clearThreadDraft(threadB);
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("reserves attachment slots before asynchronous processing", async () => {
    setServerBootstrap({
      ...serverBootstrapFixture,
      attachmentLimits: { ...serverBootstrapFixture.attachmentLimits!, maxCount: 8 },
    });
    for (let index = 0; index < 7; index += 1) {
      useComposerDraftStore.getState().addImage(
        threadA,
        makeImage({
          id: `existing-${index}`,
          previewUrl: `blob:${index}`,
          name: `existing-${index}.png`,
        }),
      );
    }
    let resolveFirst!: (result: CompressComposerImageResult) => void;
    const firstProcessor: ComposerImageProcessor = () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      });
    const firstFile = new File([new Uint8Array(2)], "first.png", { type: "image/png" });
    const secondFile = new File([new Uint8Array(2)], "second.png", { type: "image/png" });

    const firstImport = useComposerDraftStore
      .getState()
      .importImages(threadA, [firstFile], { processor: firstProcessor });
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]?.pendingCount).toBe(1);

    const secondResult = await useComposerDraftStore
      .getState()
      .importImages(threadA, [secondFile], {
        processor: vi.fn<ComposerImageProcessor>(),
      });
    expect(secondResult.failures[0]?.message).toContain("up to 8 attachments");

    resolveFirst({
      ok: true,
      file: firstFile,
      recompressed: false,
      originalSizeBytes: firstFile.size,
      finalSizeBytes: firstFile.size,
    });
    await firstImport;
    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]?.images).toHaveLength(8);
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]).toBeUndefined();
  });

  it("stores the snapshot source when preparation replaces the original file", async () => {
    const original = new File(["png"], "window-abcd.png", { type: "image/png" });
    const prepared = new File(["webp"], "window-abcd.webp", { type: "image/webp" });
    attachmentSources.set(original, "snapshot");
    await useComposerDraftStore.getState().importImages(threadA, [original], {
      processor: async () => ({
        ok: true,
        file: prepared,
        recompressed: true,
        originalSizeBytes: original.size,
        finalSizeBytes: prepared.size,
      }),
    });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]?.images[0]).toMatchObject({
      name: prepared.name,
      source: "snapshot",
    });
  });

  it("commits to the destination thread captured when the import starts", async () => {
    let resolveImport!: (result: CompressComposerImageResult) => void;
    const processor: ComposerImageProcessor = () =>
      new Promise((resolve) => {
        resolveImport = resolve;
      });
    const file = new File([new Uint8Array(3)], "bound.png", { type: "image/png" });
    const importPromise = useComposerDraftStore
      .getState()
      .importImages(threadA, [file], { processor });

    useComposerDraftStore.getState().setPrompt(threadB, "Viewing another thread");
    resolveImport({
      ok: true,
      file,
      recompressed: false,
      originalSizeBytes: file.size,
      finalSizeBytes: file.size,
    });
    await importPromise;

    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]?.images[0]?.name).toBe(
      "bound.png",
    );
    expect(useComposerDraftStore.getState().draftsByThreadId[threadB]?.images).toEqual([]);
  });

  it("cancels pending work when its destination thread is deleted", async () => {
    const processor: ComposerImageProcessor = (_file, options) =>
      new Promise((resolve) => {
        options?.signal?.addEventListener(
          "abort",
          () => resolve({ ok: false, reason: "cancelled" }),
          { once: true },
        );
      });
    const file = new File([new Uint8Array(3)], "cancel.png", { type: "image/png" });
    const importPromise = useComposerDraftStore
      .getState()
      .importImages(threadA, [file], { processor });

    useComposerDraftStore.getState().clearThreadDraft(threadA);
    await expect(importPromise).resolves.toEqual({ imported: [], failures: [], cancelled: true });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]).toBeUndefined();
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]).toBeUndefined();
  });

  it("commits successful files atomically and releases failed reservations", async () => {
    const goodFile = new File([new Uint8Array(4)], "good.png", { type: "image/png" });
    const badFile = new File([new Uint8Array(4)], "animated.gif", { type: "image/gif" });
    const processor: ComposerImageProcessor = async (file) =>
      file === goodFile
        ? {
            ok: true,
            file,
            recompressed: false,
            originalSizeBytes: file.size,
            finalSizeBytes: file.size,
          }
        : { ok: false, reason: "animated" };

    const result = await useComposerDraftStore
      .getState()
      .importImages(threadA, [goodFile, badFile], { processor });

    expect(result.imported).toHaveLength(1);
    expect(result.failures[0]?.message).toContain("is animated");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]?.images).toHaveLength(1);
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]).toBeUndefined();
  });

  it("shows a preparing tile at once and hands its id to the compressed image", async () => {
    let resolveImport!: (result: CompressComposerImageResult) => void;
    const processor: ComposerImageProcessor = () =>
      new Promise((resolve) => {
        resolveImport = resolve;
      });
    const file = new File([new Uint8Array(6)], "paste.png", { type: "image/png" });
    const compressed = new File([new Uint8Array(3)], "paste.webp", { type: "image/webp" });
    const importPromise = useComposerDraftStore
      .getState()
      .importImages(threadA, [file], { processor });

    const preparing = useComposerDraftStore.getState().imageImportsByThreadId[threadA]?.preparing;
    expect(preparing).toEqual([
      { id: expect.any(String), name: "paste.png", previewUrl: expect.stringMatching(/^blob:/) },
    ]);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadA]?.images ?? []).toEqual([]);

    resolveImport({
      ok: true,
      file: compressed,
      recompressed: true,
      originalSizeBytes: file.size,
      finalSizeBytes: compressed.size,
    });
    await importPromise;

    const [image] = useComposerDraftStore.getState().draftsByThreadId[threadA]?.images ?? [];
    expect(image).toMatchObject({ id: preparing![0]!.id, name: "paste.webp" });
    expect(image?.previewUrl).not.toBe(preparing![0]!.previewUrl);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(preparing![0]!.previewUrl);
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]).toBeUndefined();
  });

  it("drops a tile removed while preparing, including its failure", async () => {
    const resolvers: Array<(result: CompressComposerImageResult) => void> = [];
    const processor: ComposerImageProcessor = () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      });
    const kept = new File([new Uint8Array(6)], "kept.png", { type: "image/png" });
    const removed = new File([new Uint8Array(6)], "removed.png", { type: "image/png" });
    const importPromise = useComposerDraftStore
      .getState()
      .importImages(threadA, [kept, removed], { processor });
    const [keptTile, removedTile] =
      useComposerDraftStore.getState().imageImportsByThreadId[threadA]?.preparing ?? [];

    useComposerDraftStore.getState().removeImage(threadA, removedTile!.id);
    expect(useComposerDraftStore.getState().imageImportsByThreadId[threadA]).toEqual({
      pendingCount: 1,
      preparing: [keptTile],
    });

    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[0]!({
      ok: true,
      file: kept,
      recompressed: false,
      originalSizeBytes: kept.size,
      finalSizeBytes: kept.size,
    });
    resolvers[1]!({ ok: false, reason: "unreadable" });
    const result = await importPromise;

    expect(result.failures).toEqual([]);
    const images = useComposerDraftStore.getState().draftsByThreadId[threadA]?.images ?? [];
    // An unchanged file keeps the tile's URL instead of decoding a new one.
    expect(images.map((image) => [image.id, image.previewUrl])).toEqual([
      [keptTile!.id, keptTile!.previewUrl],
    ]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(removedTile!.previewUrl);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(keptTile!.previewUrl);
  });
});

describe("composerDraftStore clearComposerContent", () => {
  const threadId = ThreadId.makeUnsafe("thread-clear");
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("does not revoke blob preview URLs when clearing composer content", () => {
    const first = makeImage({
      id: "img-optimistic",
      previewUrl: "blob:optimistic",
    });
    useComposerDraftStore.getState().addImage(threadId, first);
    useComposerDraftStore.getState().addFilePaths(threadId, ["/repo/src/example.ts"]);

    useComposerDraftStore.getState().clearComposerContent(threadId);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft).toBeUndefined();
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:optimistic");
  });
});

describe("composerDraftStore syncPersistedAttachments", () => {
  const threadId = ThreadId.makeUnsafe("thread-persisted-attachments");
  let baseStorage: ReturnType<typeof createMockStorage>;

  beforeEach(() => {
    baseStorage = createMockStorage();
    setComposerDraftBaseStorageForTesting(baseStorage);
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetComposerDraftBaseStorageForTesting();
  });

  it("confirms persisted image attachments after flushing the debounced draft write", async () => {
    const image = makeImage({
      id: "img-persisted",
      previewUrl: "blob:persisted",
    });
    const attachment = {
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: "data:image/png;base64,AAAA",
    };

    useComposerDraftStore.getState().addImage(threadId, image);
    expect(getComposerReloadStatus()).toBe("pending");
    useComposerDraftStore.getState().syncPersistedAttachments(threadId, [attachment]);

    await waitForComposerDraftVerification();

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      persistedAttachments: [attachment],
      nonPersistedImageIds: [],
    });
    expect(baseStorage.setItem).toHaveBeenCalled();
    expect(getComposerReloadStatus()).toBe("ready");
  });

  it("restores Snap Shot context for copying after composer reload", async () => {
    const image = {
      ...makeImage({ id: "snapshot", previewUrl: "blob:snapshot", name: "window-abcd.png" }),
      source: "snapshot" as const,
    };
    const context = {
      ...image,
      id: "context",
      type: "file" as const,
      name: "window-abcd-context.txt",
      mimeType: "text/plain",
      file: new File(["Window title"], "window-abcd-context.txt", { type: "text/plain" }),
    };
    const store = useComposerDraftStore.getState();
    store.addImages(threadId, [image, context]);
    store.syncPersistedAttachments(
      threadId,
      await Promise.all(
        [image, context].map((attachment) => persistComposerAttachment(threadId, attachment)),
      ),
    );
    await waitForComposerDraftVerification();
    await useComposerDraftStore.persist.rehydrate();
    const attachments = useComposerDraftStore.getState().draftsByThreadId[threadId]!.images;
    const restoredImage = attachments.find(({ id }) => id === image.id)!;
    expect(findSnapshotContext(restoredImage, attachments)).toMatchObject({
      name: context.name,
      source: "snapshot",
    });
  });

  it("retains explicit persistent effort when saving and hydrating drafts", async () => {
    useComposerDraftStore.getState().setEffort(threadId, "persistent");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.effort).toBe("persistent");
    flushComposerDraftPersistence();
    await waitForComposerDraftVerification();
    await useComposerDraftStore.persist.rehydrate();
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.effort).toBe("persistent");
  });

  it.each([
    { model: "different-model" },
    { provider: "claudeAgent" as const },
    { providerInstanceId: ProviderInstanceId.makeUnsafe("different-instance") },
    { modelOptions: { codex: { reasoningEffort: "high" as const } } },
    { runtimeMode: "full-access" as const },
    { interactionMode: "plan" as const },
    { effort: "high" as const },
    { codexFastMode: true },
    { terminalContexts: [makeTerminalContext({ id: "ctx", text: "updated output" })] },
  ])("blocks reload if saving draft fields fails: %j", (patch) => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "Keep my draft");
    store.addTerminalContext(threadId, makeTerminalContext({ id: "ctx", text: "original output" }));
    expect(getComposerReloadStatus()).toBe("ready");
    const setItem = baseStorage.setItem.getMockImplementation()!;
    baseStorage.setItem.mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    useComposerDraftStore.setState((state) => ({
      draftsByThreadId: {
        ...state.draftsByThreadId,
        [threadId]: { ...state.draftsByThreadId[threadId]!, ...patch },
      },
    }));
    expect(getComposerReloadStatus()).toBe("unsaved");
    baseStorage.setItem.mockImplementation(setItem);
    useComposerDraftStore.getState().setPrompt(threadId, "Retry saving my draft");
    expect(getComposerReloadStatus()).toBe("ready");
  });

  it("marks current images as non-persisted when the debounced storage flush fails", async () => {
    const image = makeImage({
      id: "img-persist-failure",
      previewUrl: "blob:persist-failure",
    });
    const attachment = {
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: "data:image/png;base64,BBBB",
    };

    useComposerDraftStore.getState().addImage(threadId, image);
    baseStorage.setItem.mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    useComposerDraftStore.getState().syncPersistedAttachments(threadId, [attachment]);

    await waitForComposerDraftVerification();

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      persistedAttachments: [],
      nonPersistedImageIds: [image.id],
    });
    expect(getComposerReloadStatus()).toBe("unsaved");
  });
});

describe("composerDraftStore prompt stash", () => {
  const projectId = ProjectId.makeUnsafe("project-stash");
  const sourceThreadId = ThreadId.makeUnsafe("thread-dedupe");
  const destinationThreadId = ThreadId.makeUnsafe("thread-stash-destination");
  let baseStorage: ReturnType<typeof createMockStorage>;

  beforeEach(() => {
    baseStorage = createMockStorage();
    setComposerDraftBaseStorageForTesting(baseStorage);
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
      promptStashes: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetComposerDraftBaseStorageForTesting();
  });

  it("persists reply context through hydration, stash restore and clearing", async () => {
    const replyTo = {
      version: 1 as const,
      kind: "response" as const,
      threadId: sourceThreadId,
      messageId: "assistant-response" as import("@t3tools/contracts").MessageId,
      text: "Opening",
    };
    const store = useComposerDraftStore.getState();
    store.setReplyTo(sourceThreadId, replyTo);
    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    const hydrated = options.merge!(persisted, useComposerDraftStore.getInitialState());
    expect(hydrated.draftsByThreadId[sourceThreadId]?.replyTo).toEqual(replyTo);
    const saved = await store.stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
      workspaceRoot: "/repo",
    });
    expect(saved.status).toBe("stored");
    expect(
      useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.replyTo ?? null,
    ).toBeNull();
    const stashId = useComposerDraftStore.getState().promptStashes[0]!.id;
    expect(
      await store.restorePromptStash({
        stashId,
        threadId: sourceThreadId,
        projectId,
        workspaceRoots: ["/repo"],
      }),
    ).toMatchObject({ status: "restored" });
    expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.replyTo).toEqual(
      replyTo,
    );
    store.clearComposerContent(sourceThreadId);
    expect(
      useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.replyTo ?? null,
    ).toBeNull();
  });

  it("persists explicit occurrences through hydration, stash restore and clearing", async () => {
    const prompt = "@src/main.ts @creditornot/wolt-auth ";
    const mentions = [createComposerMention("src/main.ts", 0)];
    const store = useComposerDraftStore.getState();
    store.setPrompt(sourceThreadId, prompt, mentions);
    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    const hydrated = options.merge!(persisted, useComposerDraftStore.getInitialState());
    expect(hydrated.draftsByThreadId[sourceThreadId]?.mentions).toEqual(mentions);

    const saved = await store.stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
      workspaceRoot: "/repo",
    });
    expect(saved.status).toBe("stored");
    expect(
      useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.mentions ?? [],
    ).toEqual([]);
    const stashId = useComposerDraftStore.getState().promptStashes[0]!.id;
    expect(
      await store.restorePromptStash({
        stashId,
        threadId: sourceThreadId,
        projectId,
        workspaceRoots: ["/repo"],
      }),
    ).toMatchObject({ status: "restored" });
    expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.mentions).toEqual(
      mentions,
    );
    store.setPrompt(sourceThreadId, "Now " + prompt);
    expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.mentions).toEqual([
      { ...mentions[0], start: 4, end: mentions[0]!.end + 4 },
    ]);
    store.clearComposerContent(sourceThreadId);
    expect(
      useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.mentions ?? [],
    ).toEqual([]);
  });

  it("hydrates legacy drafts as literal text", () => {
    const hydrated = useComposerDraftStore.persist.getOptions().merge!(
      {
        draftsByThreadId: {
          [sourceThreadId]: { prompt: '@src/main.ts @"Makefile" ', attachments: [] },
        },
      },
      useComposerDraftStore.getInitialState(),
    );
    expect(hydrated.draftsByThreadId[sourceThreadId]?.mentions).toEqual([]);
  });

  it.each([
    { provider: "codex", instance: "codex-work", raw: "gpt-5.3", model: "gpt-5.3" },
    { provider: "claudeAgent", instance: "claude-work", raw: "opus-5[1m]", model: "opus-5" },
  ] as const)(
    "stores and restores the complete $provider draft",
    async ({ provider, instance, raw, model }) => {
      const store = useComposerDraftStore.getState();
      store.setPrompt(sourceThreadId, `Review ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`);
      store.addFilePaths(sourceThreadId, ["src/example.ts"]);
      store.addTerminalContext(sourceThreadId, makeTerminalContext({ id: "ctx-stash" }));
      store.addImage(
        sourceThreadId,
        makeImage({ id: "image-stash", previewUrl: "blob:image-stash" }),
      );
      store.setProvider(sourceThreadId, provider);
      store.setProviderInstance(sourceThreadId, ProviderInstanceId.make(instance));
      store.setModel(sourceThreadId, raw);
      store.setRuntimeMode(sourceThreadId, "auto");

      const result = await store.stashPromptDraft({
        threadId: sourceThreadId,
        projectId,
        workspaceRoot: "/repo",
      });

      expect(result.status).toBe("stored");
      expect(useComposerDraftStore.getState().promptStashes).toHaveLength(1);
      expect(useComposerDraftStore.getState().promptStashes[0]?.draft).toMatchObject({
        prompt: `Review ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`,
        filePaths: ["src/example.ts"],
        provider,
        providerInstanceId: instance,
        model,
        runtimeMode: "auto",
        attachments: [{ id: "image-stash" }],
        terminalContexts: [{ id: "ctx-stash", text: "git status\nOn branch main" }],
      });
      expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]).toMatchObject({
        prompt: "",
        filePaths: [],
        terminalContexts: [],
        provider,
        model,
      });
      expect(baseStorage.setItem).toHaveBeenCalled();

      const persistOptions = useComposerDraftStore.persist.getOptions();
      const hydrated = persistOptions.merge!(
        persistOptions.partialize!(useComposerDraftStore.getState()),
        useComposerDraftStore.getInitialState(),
      );
      expect(hydrated.promptStashes[0]?.draft.model).toBe(model);
      useComposerDraftStore.setState(hydrated);
      const stashId = useComposerDraftStore.getState().promptStashes[0]!.id;
      const restored = await useComposerDraftStore.getState().restorePromptStash({
        stashId,
        threadId: sourceThreadId,
        projectId,
        workspaceRoots: ["/repo"],
      });
      expect(restored).toMatchObject({ status: "restored" });
      expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.model).toBe(model);
      expect(
        useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.images,
      ).toHaveLength(1);
    },
  );

  it("requires confirmations before replacing content or dropping cross-thread terminals", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(sourceThreadId, INLINE_TERMINAL_CONTEXT_PLACEHOLDER);
    store.addTerminalContext(sourceThreadId, makeTerminalContext({ id: "ctx-cross-thread" }));
    store.addFilePaths(sourceThreadId, ["src/example.ts"]);
    const stored = await store.stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
      workspaceRoot: "/repo",
    });
    expect(stored.status).toBe("stored");
    const stashId = useComposerDraftStore.getState().promptStashes[0]!.id;
    useComposerDraftStore.getState().setPrompt(destinationThreadId, "keep this first");

    expect(
      await useComposerDraftStore.getState().restorePromptStash({
        stashId,
        threadId: destinationThreadId,
        projectId,
        workspaceRoots: ["/other"],
      }),
    ).toMatchObject({ status: "needs-replace-confirmation" });
    expect(
      await useComposerDraftStore.getState().restorePromptStash({
        stashId,
        threadId: destinationThreadId,
        projectId,
        workspaceRoots: ["/other"],
        replaceNonEmpty: true,
      }),
    ).toMatchObject({ status: "needs-terminal-confirmation", invalidTerminalContextCount: 1 });

    const restored = await useComposerDraftStore.getState().restorePromptStash({
      stashId,
      threadId: destinationThreadId,
      projectId,
      workspaceRoots: ["/other"],
      replaceNonEmpty: true,
      dropInvalidTerminalContexts: true,
    });
    expect(restored).toMatchObject({ status: "restored" });
    expect(useComposerDraftStore.getState().draftsByThreadId[destinationThreadId]).toMatchObject({
      prompt: "",
      filePaths: ["src/example.ts"],
      terminalContexts: [],
    });
    expect(useComposerDraftStore.getState().promptStashes).toHaveLength(1);
  });

  it("stashes the transferable draft while keeping terminal context on the source", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(sourceThreadId, "Review " + INLINE_TERMINAL_CONTEXT_PLACEHOLDER);
    store.addTerminalContext(sourceThreadId, makeTerminalContext({ id: "ctx-source" }));
    store.addImage(sourceThreadId, makeImage({ id: "img-transfer", previewUrl: "blob:transfer" }));
    const stash = await store.stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
      keepThreadContext: true,
    });
    expect(stash).toMatchObject({
      status: "stored",
      stash: { draft: { prompt: "Review ", terminalContexts: [] } },
    });
    if (stash.status !== "stored") throw new Error(stash.status);
    expect(
      await store.restorePromptStash({
        stashId: stash.stash.id,
        threadId: destinationThreadId,
        projectId,
        workspaceRoots: ["/other"],
      }),
    ).toMatchObject({ status: "restored" });
    const drafts = useComposerDraftStore.getState().draftsByThreadId;
    expect(drafts[sourceThreadId]).toMatchObject({
      prompt: INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
      images: [],
      terminalContexts: [{ id: "ctx-source" }],
    });
    expect(drafts[destinationThreadId]).toMatchObject({
      prompt: "Review ",
      images: [{ id: "img-transfer" }],
      terminalContexts: [],
    });
  });

  it.each([true, false])(
    "detaches a stashed source only after a successful save (fail: %s)",
    async (fail) => {
      const store = useComposerDraftStore.getState();
      const threadId = destinationThreadId;
      const origin = { scope: "local", threadId: sourceThreadId };
      const reference = "[Source thread](f5://thread/" + sourceThreadId + ")";
      store.setProjectDraftThreadId(projectId, threadId);
      store.setPrompt(threadId, reference);
      store.setDraftThreadContext(threadId, { continuedFrom: origin });
      if (fail)
        baseStorage.setItem.mockImplementation(() => {
          throw new Error("quota exceeded");
        });
      const result = await store.stashPromptDraft({ threadId, projectId, workspaceRoot: "/repo" });
      expect(result.status).toBe(fail ? "failed" : "stored");
      expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(fail ? origin : undefined);
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt ?? "").toBe(
        fail ? reference : "",
      );
    },
  );

  it("rolls back the composer if durable stash persistence fails", async () => {
    useComposerDraftStore.getState().setPrompt(sourceThreadId, "Never lose this");
    baseStorage.setItem.mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    const result = await useComposerDraftStore.getState().stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
    });

    expect(result).toMatchObject({ status: "failed" });
    expect(useComposerDraftStore.getState().draftsByThreadId[sourceThreadId]?.prompt).toBe(
      "Never lose this",
    );
    expect(useComposerDraftStore.getState().promptStashes).toEqual([]);
  });

  it("replaces legacy image bytes with upload references when stashing", async () => {
    const image = makeImage({ id: "oversized-stash", previewUrl: "blob:oversized-stash" });
    useComposerDraftStore.getState().addImage(sourceThreadId, image);
    useComposerDraftStore.getState().syncPersistedAttachments(sourceThreadId, [
      {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: `data:image/png;base64,${"a".repeat(3_000_001)}`,
      },
    ]);

    const result = await useComposerDraftStore.getState().stashPromptDraft({
      threadId: sourceThreadId,
      projectId,
    });

    expect(result).toMatchObject({ status: "stored" });
    const saved = useComposerDraftStore.getState().promptStashes[0]?.draft.attachments[0];
    expect(saved?.uploadId).toBeTruthy();
    expect(saved?.dataUrl).toBe("");
  });

  it("keeps only the twenty newest saved prompts", async () => {
    for (let index = 0; index < 21; index += 1) {
      useComposerDraftStore.getState().setPrompt(sourceThreadId, `Prompt ${index}`);
      const result = await useComposerDraftStore.getState().stashPromptDraft({
        threadId: sourceThreadId,
        projectId,
      });
      expect(result.status).toBe("stored");
    }

    const stashes = useComposerDraftStore.getState().promptStashes;
    expect(stashes).toHaveLength(20);
    expect(stashes[0]?.preview).toBe("Prompt 20");
    expect(stashes.at(-1)?.preview).toBe("Prompt 1");
  });
});

describe("composerDraftStore file paths", () => {
  const threadId = ThreadId.makeUnsafe("thread-files");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("deduplicates exact file paths while preserving insertion order", () => {
    useComposerDraftStore
      .getState()
      .addFilePaths(threadId, ["/repo/src/a.ts", "/repo/src/a.ts", "/repo/src/b.ts"]);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.filePaths).toEqual([
      "/repo/src/a.ts",
      "/repo/src/b.ts",
    ]);
  });

  it("removes file paths from the draft", () => {
    useComposerDraftStore.getState().addFilePaths(threadId, ["/repo/src/a.ts", "/repo/src/b.ts"]);
    useComposerDraftStore.getState().removeFilePath(threadId, "/repo/src/a.ts");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.filePaths).toEqual([
      "/repo/src/b.ts",
    ]);
  });

  it("replaces file paths with the normalized set when setFilePaths is used", () => {
    useComposerDraftStore.getState().addFilePaths(threadId, ["/repo/src/a.ts"]);
    useComposerDraftStore
      .getState()
      .setFilePaths(threadId, ["/repo/src/b.ts", "/repo/src/b.ts", "/repo/src/c.ts"]);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.filePaths).toEqual([
      "/repo/src/b.ts",
      "/repo/src/c.ts",
    ]);
  });
});

describe("composerDraftStore terminal contexts", () => {
  const threadId = ThreadId.makeUnsafe("thread-dedupe");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("deduplicates identical terminal contexts by selection signature", () => {
    const first = makeTerminalContext({ id: "ctx-1" });
    const duplicate = makeTerminalContext({ id: "ctx-2" });

    useComposerDraftStore.getState().addTerminalContexts(threadId, [first, duplicate]);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-1"]);
  });

  it("clears terminal contexts when clearing composer content", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContext(threadId, makeTerminalContext({ id: "ctx-1" }));

    useComposerDraftStore.getState().clearComposerContent(threadId);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("inserts terminal contexts at the requested inline prompt position", () => {
    const firstInsertion = insertInlineTerminalContextPlaceholder("alpha beta", 6);
    const secondInsertion = insertInlineTerminalContextPlaceholder(firstInsertion.prompt, 0);

    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(
          threadId,
          firstInsertion.prompt,
          makeTerminalContext({ id: "ctx-1" }),
          firstInsertion.contextIndex,
        ),
    ).toBe(true);
    expect(
      useComposerDraftStore.getState().insertTerminalContext(
        threadId,
        secondInsertion.prompt,
        makeTerminalContext({
          id: "ctx-2",
          terminalLabel: "Terminal 2",
          lineStart: 9,
          lineEnd: 10,
        }),
        secondInsertion.contextIndex,
      ),
    ).toBe(true);

    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId];
    expect(draft?.prompt).toBe(
      `${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} alpha ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} beta`,
    );
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-2", "ctx-1"]);
  });

  it("persists terminal context text so restored drafts remain sendable", () => {
    const baseStorage = createMockStorage();
    setComposerDraftBaseStorageForTesting(baseStorage);
    try {
      useComposerDraftStore
        .getState()
        .addTerminalContext(threadId, makeTerminalContext({ id: "ctx-persist" }));
      flushComposerDraftPersistence();
    } finally {
      resetComposerDraftBaseStorageForTesting();
    }

    const written = baseStorage.setItem.mock.calls.at(-1)?.[1];
    expect(written, "Expected the draft to be written to storage.").toBeTypeOf("string");
    const persistedState = (JSON.parse(written!) as { state: unknown }).state as {
      draftsByThreadId?: Record<
        string,
        {
          filePaths?: string[];
          terminalContexts?: Array<Record<string, unknown>>;
        }
      >;
    };

    expect(
      persistedState.draftsByThreadId?.[threadId]?.terminalContexts?.[0],
      "Expected terminal context metadata to be persisted.",
    ).toMatchObject({
      id: "ctx-persist",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 4,
      lineEnd: 5,
    });
    expect(persistedState.draftsByThreadId?.[threadId]?.filePaths).toBeUndefined();
    expect(persistedState.draftsByThreadId?.[threadId]?.terminalContexts?.[0]?.text).toBe(
      "git status\nOn branch main",
    );
  });

  it("replaces the composer text with a recovered prompt by default", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "Existing draft");
    store.placeRecoveredPrompt(threadId, "rewind-replace", "Recovered prompt");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe(
      "Recovered prompt",
    );
  });

  it("persists recovered rewind placement across edits and hydration", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "Existing draft");
    store.placeRecoveredPrompt(threadId, "rewind-operation", "Recovered prompt", "append");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe(
      "Existing draft\n\nRecovered prompt",
    );
    store.setPrompt(threadId, "Edited recovered prompt");
    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    const hydrated = options.merge!(persisted, useComposerDraftStore.getInitialState());
    useComposerDraftStore.setState(hydrated);
    useComposerDraftStore
      .getState()
      .placeRecoveredPrompt(threadId, "rewind-operation", "Recovered prompt");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe(
      "Edited recovered prompt",
    );
  });

  it("persists and hydrates file paths", () => {
    useComposerDraftStore
      .getState()
      .addFilePaths(threadId, ["/repo/path with spaces/file.ts", "/repo/src/another.ts"]);

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const persistedState = persistApi.getOptions().partialize(useComposerDraftStore.getState()) as {
      draftsByThreadId?: Record<string, { filePaths?: string[] }>;
    };

    expect(persistedState.draftsByThreadId?.[threadId]?.filePaths).toEqual([
      "/repo/path with spaces/file.ts",
      "/repo/src/another.ts",
    ]);

    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: [],
            filePaths: ["/repo/path with spaces/file.ts", "/repo/src/another.ts"],
          },
        },
        draftThreadsByThreadId: {},
        projectDraftThreadIdByProjectId: {},
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadId[threadId]?.filePaths).toEqual([
      "/repo/path with spaces/file.ts",
      "/repo/src/another.ts",
    ]);
  });

  it("hydrates persisted terminal contexts without in-memory snapshot text", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
            attachments: [],
            terminalContexts: [
              {
                id: "ctx-rehydrated",
                threadId,
                createdAt: "2026-03-13T12:00:00.000Z",
                terminalId: "default",
                terminalLabel: "Terminal 1",
                lineStart: 4,
                lineEnd: 5,
              },
            ],
          },
        },
        draftThreadsByThreadId: {},
        projectDraftThreadIdByProjectId: {},
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadId[threadId]?.terminalContexts).toMatchObject([
      {
        id: "ctx-rehydrated",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 5,
        text: "",
      },
    ]);
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.makeUnsafe("project-a");
  const otherProjectId = ProjectId.makeUnsafe("project-b");
  const threadId = ThreadId.makeUnsafe("thread-a");
  const otherThreadId = ThreadId.makeUnsafe("thread-b");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it.each(["mapping", "context"] as const)(
    "keeps worktree intent but clears project-specific paths on %s changes",
    (method) => {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(projectId, threadId, {
        branch: "local-only",
        worktreePath: "/machine-a/worktree",
        envMode: "worktree",
        runSetupScript: false,
      });
      if (method === "mapping") store.setProjectDraftThreadId(otherProjectId, threadId);
      else store.setDraftThreadContext(threadId, { projectId: otherProjectId });
      expect(store.getDraftThread(threadId)).toMatchObject({
        projectId: otherProjectId,
        branch: null,
        worktreePath: null,
        envMode: "worktree",
        runSetupScript: false,
      });
    },
  );

  it("reserves sending drafts without deleting them or replacing a newer draft on failure", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, { envMode: "worktree", branch: "main" });
    store.setPrompt(threadId, "sent prompt");
    store.setDraftThreadContext(threadId, { promoting: true });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toBeNull();
    store.setProjectDraftThreadId(projectId, otherThreadId, {
      envMode: "worktree",
      branch: "main",
    });
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).not.toBeNull();
    pruneOrphanedDraftThreads(new Set([projectId]));
    expect(useComposerDraftStore.getState().getDraftThread(threadId)?.promoting).toBe(true);
    store.setDraftThreadContext(threadId, { promoting: false });
    pruneOrphanedDraftThreads(new Set([projectId]));
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe("sent prompt");
  });

  it("clears promotion when rekeying a rolled-back bootstrap draft", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, "retry this prompt");
    store.setDraftThreadContext(threadId, { promoting: true });
    expect(store.rekeyDraftThread(threadId, otherThreadId)).toBe(true);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(otherThreadId)?.promoting).toBe(false);
    await flushComposerDraftPersistence();
    await useComposerDraftStore.persist.rehydrate();
    pruneOrphanedDraftThreads(new Set([projectId]));
    expect(useComposerDraftStore.getState().draftsByThreadId[otherThreadId]?.prompt).toBe(
      "retry this prompt",
    );
  });

  it("keeps the source chip beyond the send limit while the user edits the draft", () => {
    const store = useComposerDraftStore.getState();
    const origin = { scope: "local", threadId: otherThreadId };
    const source = "[Source](f5://thread/" + otherThreadId + ")";
    const extra = Array.from(
      { length: THREAD_REFERENCE_MAX_PER_MESSAGE },
      (_, index) => "[Extra](f5://thread/extra-" + index + ")",
    );
    const oversized = [...extra, source].join(" ");
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, source);
    store.setDraftThreadContext(threadId, { continuedFrom: origin });
    store.setPrompt(threadId, oversized);
    expect(exceedsThreadReferenceLimit(oversized)).toBe(true);
    expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(origin);
    store.setPrompt(threadId, source);
    expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(origin);
    store.setPrompt(threadId, extra.join(" "));
    expect(store.getDraftThread(threadId)?.continuedFrom).toBeUndefined();
  });

  it.each([true, false])("rechecks the source chip on stash restore (keep: %s)", async (keep) => {
    const store = useComposerDraftStore.getState();
    const origin = { scope: "local", threadId: otherThreadId };
    const reference = "[Source thread](f5://thread/" + otherThreadId + ")";
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, keep ? reference : "Unrelated request");
    await store.stashPromptDraft({ threadId, projectId, workspaceRoot: "/repo" });
    store.setPrompt(threadId, reference);
    store.setDraftThreadContext(threadId, { continuedFrom: origin });
    const result = await store.restorePromptStash({
      stashId: useComposerDraftStore.getState().promptStashes[0]!.id,
      threadId,
      projectId,
      workspaceRoots: ["/repo"],
      replaceNonEmpty: true,
    });
    expect(result.status).toBe("restored");
    expect(
      useComposerDraftStore.getState().draftThreadsByThreadId[threadId]?.continuedFrom,
    ).toEqual(keep ? origin : undefined);
  });

  it.each([true, false])(
    "uses the final prompt after a failed first send (restore: %s)",
    (restore) => {
      const store = useComposerDraftStore.getState();
      const origin = { scope: "local", threadId: otherThreadId };
      const reference = "[Source thread](f5://thread/" + otherThreadId + ")";
      store.setProjectDraftThreadId(projectId, threadId);
      store.setPrompt(threadId, reference);
      store.setDraftThreadContext(threadId, { continuedFrom: origin, promoting: true });
      store.setPrompt(threadId, "");
      store.setPrompt(threadId, restore ? reference : "Another task");
      expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(origin);
      settleDraftThreadPromotion(threadId, "restored");
      expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(restore ? origin : undefined);
    },
  );

  it.each([true, false])(
    "promotes a continued draft only when its chip remains (keep: %s)",
    (keep) => {
      const store = useComposerDraftStore.getState();
      const origin = { scope: "local", threadId: otherThreadId };
      const reference = "[Source thread](f5://thread/" + otherThreadId + ")";
      store.setProjectDraftThreadId(projectId, threadId);
      store.setPrompt(threadId, reference);
      store.setDraftThreadContext(threadId, { continuedFrom: origin });
      store.setPrompt(threadId, (keep ? reference : "") + " test");
      store.setDraftThreadContext(threadId, { promoting: true });
      settleDraftThreadPromotion(threadId, "restored");
      expect(useContinuationLinks.getState().links).toEqual([]);
      const retry = ThreadId.make("rekeyed");
      store.rekeyDraftThread(threadId, retry);
      store.setDraftThreadContext(retry, { promoting: true });
      settleDraftThreadPromotion(retry, "accepted", true);
      expect(useContinuationLinks.getState().links).toEqual(
        keep ? [{ ...origin, child: "thread:" + retry }] : [],
      );
      useContinuationLinks.setState({ links: [] });
    },
  );

  const shell = { id: threadId, projectId, latestTurn: null, messages: [] };

  it.each(["snapshot", "event"])(
    "recovers an admitted continuation after reload only once the server confirms a send via %s",
    async (confirmation) => {
      const storage = createMockStorage();
      setComposerDraftBaseStorageForTesting(storage);
      try {
        const store = useComposerDraftStore.getState();
        const origin = { scope: "local", threadId: otherThreadId };
        store.setProjectDraftThreadId(projectId, threadId);
        store.setPrompt(threadId, "[Source thread](f5://thread/" + otherThreadId + ")");
        store.setDraftThreadContext(threadId, { continuedFrom: origin, promoting: true });
        store.clearComposerContent(threadId);
        store.setProjectDraftThreadId(projectId, ThreadId.make("other-draft"));
        flushComposerDraftPersistence();
        await useComposerDraftStore.persist.rehydrate();
        pruneOrphanedDraftThreads(new Set([projectId]), [shell]);
        expect(store.getDraftThread(threadId)?.promoting).toBeUndefined();
        const admitted = { ...shell, messages: [{ role: "user" }] };
        clearPromotedDraftThreads([{ ...admitted, projectId: otherProjectId }]);
        clearPromotedDraftThreads([shell]);
        expect(store.getDraftThread(threadId)?.continuedFrom).toEqual(origin);
        expect(useContinuationLinks.getState().links).toEqual([]);
        if (confirmation === "snapshot") clearPromotedDraftThreads([admitted]);
        else clearPromotedDraftThreads([shell], threadId);
        expect(store.getDraftThread(threadId)).toBeNull();
        expect(useContinuationLinks.getState().links).toEqual([
          { ...origin, child: "thread:" + threadId },
        ]);
        useContinuationLinks.getState().unlink(origin.scope, "thread:" + threadId);
        clearPromotedDraftThreads([admitted]);
        expect(useContinuationLinks.getState().links).toEqual([]);
      } finally {
        resetComposerDraftBaseStorageForTesting();
        useContinuationLinks.setState({ links: [] });
      }
    },
  );

  it("preserves an unresolved bootstrap across server sync so rollback can rekey it", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setDraftThreadContext(threadId, { promoting: true });
    clearPromotedDraftThreads([shell]);
    expect(store.getDraftThread(threadId)?.promoting).toBe(true);
    store.setProjectDraftThreadId(projectId, otherThreadId);
    store.setPrompt(threadId, "retry after bootstrap rollback");
    settleDraftThreadPromotion(threadId, "restored");
    expect(store.rekeyDraftThread(threadId, ThreadId.makeUnsafe("rollback-retry"))).toBe(true);
    pruneOrphanedDraftThreads(new Set([projectId]));
    expect(
      useComposerDraftStore.getState().draftsByThreadId[ThreadId.makeUnsafe("rollback-retry")]
        ?.prompt,
    ).toBe("retry after bootstrap rollback");
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      otherThreadId,
    );
  });

  it.each([true, false])(
    "finishes accepted promotion when server sync already arrived: %s",
    (serverSeen) => {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(projectId, threadId);
      store.setDraftThreadContext(threadId, { promoting: true });
      if (serverSeen) clearPromotedDraftThreads([shell]);
      settleDraftThreadPromotion(threadId, "accepted", serverSeen);
      expect(store.getDraftThreadByProjectId(projectId)).toBeNull();
      if (!serverSeen) {
        expect(store.getDraftThread(threadId)?.promoting).toBe("accepted");
        clearPromotedDraftThreads([shell]);
      }
      expect(store.getDraftThread(threadId)).toBeNull();
    },
  );

  it("releases a restored transport-failed draft without replacing a newer project's draft", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setDraftThreadContext(threadId, { promoting: true });
    store.setProjectDraftThreadId(projectId, otherThreadId);
    store.setPrompt(threadId, "restored");
    settleDraftThreadPromotion(threadId, "restored");
    expect(store.getDraftThread(threadId)?.promoting).toBe(false);
    expect(store.getDraftThreadByProjectId(projectId)?.threadId).toBe(otherThreadId);
  });

  it("does not persist promotion or churn unchanged draft context", async () => {
    const storage = createMockStorage();
    setComposerDraftBaseStorageForTesting(storage);
    try {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(projectId, threadId, { branch: "main" });
      const before = useComposerDraftStore.getState();
      store.setDraftThreadContext(threadId, { branch: "main" });
      expect(useComposerDraftStore.getState()).toBe(before);
      store.setDraftThreadContext(threadId, { promoting: true });
      await flushComposerDraftPersistence();
      const written = storage.setItem.mock.calls.at(-1)?.[1];
      expect(written).toBeDefined();
      expect(written).not.toContain('"promoting"');
    } finally {
      resetComposerDraftBaseStorageForTesting();
    }
  });

  it("retains an unmapped failed send through persistence and reconnect", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setDraftThreadContext(threadId, { promoting: true });
    store.setProjectDraftThreadId(projectId, otherThreadId);
    store.setPrompt(otherThreadId, "new edits");
    store.setPrompt(threadId, "failed send");
    store.setFilePaths(threadId, ["/repo/retry-file"]);
    store.setDraftThreadContext(threadId, { promoting: false });
    await flushComposerDraftPersistence();
    await useComposerDraftStore.persist.rehydrate();
    pruneOrphanedDraftThreads(new Set([projectId]));
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe("failed send");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.filePaths).toEqual([
      "/repo/retry-file",
    ]);
    expect(useComposerDraftStore.getState().draftsByThreadId[otherThreadId]?.prompt).toBe(
      "new edits",
    );
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      otherThreadId,
    );
  });

  it("persists creation options without a version bump and keeps them across context changes", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, { envMode: "worktree", branch: "main" });
    store.setDraftThreadContext(threadId, {
      worktreeBranchName: "feature/named",
      runSetupScript: false,
    });
    store.setDraftThreadContext(threadId, { branch: "other-base" });
    store.setProjectDraftThreadId(projectId, threadId, { envMode: "worktree" });
    await flushComposerDraftPersistence();
    useComposerDraftStore.setState({
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    await useComposerDraftStore.persist.rehydrate();
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toMatchObject({
      branch: "other-base",
      worktreeBranchName: "feature/named",
      runSetupScript: false,
    });
    useComposerDraftStore
      .getState()
      .setDraftThreadContext(threadId, { worktreeBranchName: null, runSetupScript: null });
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toMatchObject({
      worktreeBranchName: null,
      runSetupScript: null,
    });
  });

  it("moves a failed bootstrap draft to a fresh thread id without losing its prompt", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, {
      branch: "feature/test",
      worktreePath: null,
      envMode: "worktree",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    store.setPrompt(threadId, "keep this prompt");

    expect(store.rekeyDraftThread(threadId, otherThreadId)).toBe(true);

    const next = useComposerDraftStore.getState();
    expect(next.getDraftThread(threadId)).toBeNull();
    expect(next.getDraftThread(otherThreadId)).toMatchObject({
      projectId,
      branch: "feature/test",
      envMode: "worktree",
    });
    expect(next.draftsByThreadId[otherThreadId]?.prompt).toBe("keep this prompt");
    expect(next.draftsByThreadId[threadId]).toBeUndefined();
    expect(next.getDraftThreadByProjectId(projectId, { envMode: "worktree" })?.threadId).toBe(
      otherThreadId,
    );
    expect(next.rekeyDraftThread(threadId, otherThreadId)).toBe(false);
  });

  it("stores and reads project draft thread ids via actions", () => {
    const store = useComposerDraftStore.getState();
    expect(store.getDraftThreadByProjectId(projectId)).toBeNull();
    expect(store.getDraftThread(threadId)).toBeNull();

    store.setProjectDraftThreadId(projectId, threadId, {
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toEqual({
      threadId,
      projectId,
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      envMode: "worktree",
      worktreeBranchName: null,
      runSetupScript: null,
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toEqual({
      projectId,
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      envMode: "worktree",
      worktreeBranchName: null,
      runSetupScript: null,
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("clears only matching project draft mapping entries", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, "hello");

    store.clearProjectDraftThreadById(projectId, otherThreadId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      threadId,
    );

    store.clearProjectDraftThreadById(projectId, threadId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toBeNull();
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("clears project draft mapping by project id", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, "hello");
    store.clearProjectDraftThreadId(projectId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toBeNull();
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("clears orphaned composer drafts when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, "orphan me");

    store.setProjectDraftThreadId(projectId, otherThreadId);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toBeNull();
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("keeps local and worktree draft threads for the same project separate", () => {
    const store = useComposerDraftStore.getState();
    const localThreadId = ThreadId.makeUnsafe("thread-local");
    const worktreeThreadId = ThreadId.makeUnsafe("thread-worktree");

    store.setProjectDraftThreadId(projectId, localThreadId, {
      envMode: "local",
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    store.setPrompt(localThreadId, "local draft");
    store.setProjectDraftThreadId(projectId, worktreeThreadId, {
      envMode: "worktree",
      worktreePath: null,
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    store.setPrompt(worktreeThreadId, "worktree draft");

    expect(
      useComposerDraftStore
        .getState()
        .getDraftThreadByProjectId(projectId, { envMode: "local", worktreePath: null })?.threadId,
    ).toBe(localThreadId);
    expect(
      useComposerDraftStore
        .getState()
        .getDraftThreadByProjectId(projectId, { envMode: "worktree", worktreePath: null })
        ?.threadId,
    ).toBe(worktreeThreadId);
    expect(useComposerDraftStore.getState().draftsByThreadId[localThreadId]?.prompt).toBe(
      "local draft",
    );
    expect(useComposerDraftStore.getState().draftsByThreadId[worktreeThreadId]?.prompt).toBe(
      "worktree draft",
    );
  });

  it("uses printable project draft keys while still reading legacy keys", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);

    expect(Object.keys(useComposerDraftStore.getState().projectDraftThreadIdByProjectId)).toEqual([
      `${projectId}::local`,
    ]);

    useComposerDraftStore.setState({
      projectDraftThreadIdByProjectId: {
        [`${projectId}\u0000local`]: threadId,
      },
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      threadId,
    );
  });

  it("chooses a deterministic latest project draft when createdAt values tie", () => {
    const store = useComposerDraftStore.getState();
    const lowerThreadId = ThreadId.makeUnsafe("thread-a");
    const higherThreadId = ThreadId.makeUnsafe("thread-z");
    const createdAt = "2026-01-01T00:00:00.000Z";

    store.setProjectDraftThreadId(projectId, higherThreadId, {
      envMode: "worktree",
      createdAt,
    });
    store.setProjectDraftThreadId(projectId, lowerThreadId, {
      envMode: "local",
      createdAt,
    });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      higherThreadId,
    );
  });

  it("keeps composer drafts when the thread is still mapped by another project", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setProjectDraftThreadId(otherProjectId, threadId);
    store.setPrompt(threadId, "keep me");

    store.clearProjectDraftThreadId(projectId);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toBeNull();
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectId(otherProjectId)?.threadId,
    ).toBe(threadId);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe("keep me");
  });

  it("clears draft registration independently", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.clearDraftThread(threadId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toBeNull();
  });

  it("updates branch context on an existing draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, {
      branch: "main",
      worktreePath: null,
    });
    store.setDraftThreadContext(threadId, {
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      threadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toMatchObject({
      projectId,
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
      envMode: "worktree",
    });
  });

  it("binds explicit sharing confirmation to the selected draft workspace", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setDraftThreadContext(threadId, {
      branch: "topic",
      worktreePath: "/managed/topic",
      sharedFilesystemConfirmed: true,
    });
    expect(store.getDraftThread(threadId)?.sharedFilesystemConfirmed).toBe(true);
    store.setDraftThreadContext(threadId, { runtimeMode: "full-access" });
    expect(store.getDraftThread(threadId)?.sharedFilesystemConfirmed).toBe(true);
    store.setDraftThreadContext(threadId, { branch: "another", worktreePath: "/managed/another" });
    expect(store.getDraftThread(threadId)?.sharedFilesystemConfirmed).toBeUndefined();
  });

  it("keeps a multi-repo worktree opt-in until it is cleared or the project changes", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBeUndefined();
    store.setDraftThreadContext(threadId, { plainWorktreeOptIn: true });
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBe(true);
    store.setDraftThreadContext(threadId, { runtimeMode: "full-access" });
    store.setProjectDraftThreadId(projectId, threadId);
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBe(true);
    store.setDraftThreadContext(threadId, { plainWorktreeOptIn: false });
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBeUndefined();

    store.setDraftThreadContext(threadId, { plainWorktreeOptIn: true });
    store.setDraftThreadContext(threadId, { projectId: otherProjectId });
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBeUndefined();
    store.setDraftThreadContext(threadId, { plainWorktreeOptIn: true });
    store.setProjectDraftThreadId(projectId, threadId);
    expect(store.getDraftThread(threadId)?.plainWorktreeOptIn).toBeUndefined();
  });

  it("hydrates only a true multi-repo worktree opt-in", () => {
    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const draft = (plainWorktreeOptIn: unknown) => ({
      projectId,
      createdAt: "2026-11-23T00:00:00.000Z",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      envMode: "worktree",
      plainWorktreeOptIn,
    });
    const merged = merge(
      {
        draftsByThreadId: {},
        draftThreadsByThreadId: { [threadId]: draft(true), [otherThreadId]: draft("yes") },
        projectDraftThreadIdByProjectId: {},
      },
      useComposerDraftStore.getInitialState(),
    );
    expect(merged.draftThreadsByThreadId[threadId]?.plainWorktreeOptIn).toBe(true);
    expect(merged.draftThreadsByThreadId[otherThreadId]?.plainWorktreeOptIn).toBeUndefined();
  });

  it("preserves existing branch and worktree when setProjectDraftThreadId receives undefined", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, {
      branch: "main",
      worktreePath: "/tmp/main-worktree",
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
    };
    store.setProjectDraftThreadId(projectId, threadId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toMatchObject({
      projectId,
      branch: "main",
      worktreePath: "/tmp/main-worktree",
      envMode: "worktree",
    });
  });

  it("preserves worktree env mode without a worktree path", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId, {
      branch: "feature/base",
      worktreePath: null,
      envMode: "worktree",
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
      envMode: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: "local" | "worktree";
    };
    store.setProjectDraftThreadId(projectId, threadId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(threadId)).toMatchObject({
      projectId,
      branch: "feature/base",
      worktreePath: null,
      envMode: "worktree",
    });
  });

  it("prunes orphaned project draft mappings and draft threads together", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectId, threadId);
    store.setPrompt(threadId, "keep me");
    store.setProjectDraftThreadId(otherProjectId, otherThreadId);
    store.setPrompt(otherThreadId, "remove me");

    pruneOrphanedDraftThreads(new Set([projectId]));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(projectId)?.threadId).toBe(
      threadId,
    );
    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(otherProjectId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(otherThreadId)).toBeNull();
    expect(useComposerDraftStore.getState().draftsByThreadId[otherThreadId]).toBeUndefined();
  });
});

describe("composerDraftStore codex fast mode", () => {
  const threadId = ThreadId.makeUnsafe("thread-service-tier");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("stores codex fast mode in the draft", () => {
    const store = useComposerDraftStore.getState();
    store.setCodexFastMode(threadId, true);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.codexFastMode).toBe(true);
  });

  it("clears codex fast mode when reset to the default", () => {
    const store = useComposerDraftStore.getState();
    store.setCodexFastMode(threadId, true);
    store.setCodexFastMode(threadId, false);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });
});

describe("composerDraftStore setModel", () => {
  const threadId = ThreadId.makeUnsafe("thread-model");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("keeps explicit DEFAULT_MODEL overrides instead of coercing to null", () => {
    const store = useComposerDraftStore.getState();

    store.setModel(threadId, "gpt-5.3-codex");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.model).toBe(
      "gpt-5.3-codex",
    );
  });

  it.each(["codex", "codex_personal"])(
    "preserves an alias-shaped custom model for instance %s across persistence",
    (instance) => {
      const store = useComposerDraftStore.getState();
      store.setProvider(threadId, "codex");
      store.setProviderInstance(threadId, ProviderInstanceId.make(instance));
      store.setModel(threadId, " gpt-5.3 ");
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.model).toBe("gpt-5.3");

      const merge = useComposerDraftStore.persist.getOptions().merge!;
      const merged = merge(
        {
          draftsByThreadId: {
            [threadId]: {
              prompt: "keep draft",
              provider: "codex",
              providerInstanceId: instance,
              model: "gpt-5.3",
            },
          },
        },
        useComposerDraftStore.getInitialState(),
      ) as ReturnType<typeof useComposerDraftStore.getState>;
      expect(merged.draftsByThreadId[threadId]).toMatchObject({
        prompt: "keep draft",
        model: "gpt-5.3",
      });
    },
  );

  it("still upgrades aliases in legacy drafts without an instance", () => {
    useComposerDraftStore.getState().setModel(threadId, "gpt-5.3");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.model).toBe(
      "gpt-5.3-codex",
    );
  });

  it.each(["[1m]", "[200k]"])(
    "cleans Claude suffix %s without rewriting the custom slug",
    (suffix) => {
      const store = useComposerDraftStore.getState();
      store.setProvider(threadId, "claudeAgent");
      store.setProviderInstance(threadId, ProviderInstanceId.make("claude_personal"));
      store.setModel(threadId, " opus-5" + suffix + " ");
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.model).toBe("opus-5");
      const merged = useComposerDraftStore.persist.getOptions().merge!(
        {
          draftsByThreadId: {
            [threadId]: {
              prompt: "keep draft",
              provider: "claudeAgent",
              providerInstanceId: "claude_personal",
              model: "opus-5" + suffix,
            },
          },
        },
        useComposerDraftStore.getInitialState(),
      );
      expect(merged.draftsByThreadId[threadId]?.model).toBe("opus-5");
    },
  );
});

describe("composerDraftStore setProvider", () => {
  const threadId = ThreadId.makeUnsafe("thread-provider");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("persists provider-only selection even when prompt/model are empty", () => {
    const store = useComposerDraftStore.getState();

    store.setProvider(threadId, "codex");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.provider).toBe("codex");
  });

  it("removes empty provider-only draft when provider is reset", () => {
    const store = useComposerDraftStore.getState();

    store.setProvider(threadId, "codex");
    store.setProvider(threadId, null);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("stores an exact provider instance and clears it when the driver changes", () => {
    const store = useComposerDraftStore.getState();
    const instanceId = ProviderInstanceId.make("codex_personal");

    store.setProvider(threadId, "codex");
    store.setProviderInstance(threadId, instanceId);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "codex",
      providerInstanceId: instanceId,
    });

    store.setProvider(threadId, "claudeAgent");
    expect(
      useComposerDraftStore.getState().draftsByThreadId[threadId]?.providerInstanceId,
    ).toBeNull();
  });
});

describe("composerDraftStore runtime and interaction settings", () => {
  const threadId = ThreadId.makeUnsafe("thread-settings");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("stores runtime mode overrides in the composer draft", () => {
    const store = useComposerDraftStore.getState();

    store.setRuntimeMode(threadId, "approval-required");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.runtimeMode).toBe(
      "approval-required",
    );
  });

  it.each(["auto-accept-edits", "auto"] as const)(
    "persists the %s runtime mode without dropping it",
    (runtimeMode) => {
      useComposerDraftStore.getState().setRuntimeMode(threadId, runtimeMode);

      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.runtimeMode).toBe(
        runtimeMode,
      );
    },
  );

  it("stores interaction mode overrides in the composer draft", () => {
    const store = useComposerDraftStore.getState();

    store.setInteractionMode(threadId, "plan");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.interactionMode).toBe(
      "plan",
    );
  });

  it("removes empty settings-only drafts when overrides are cleared", () => {
    const store = useComposerDraftStore.getState();

    store.setRuntimeMode(threadId, "approval-required");
    store.setInteractionMode(threadId, "plan");
    store.setRuntimeMode(threadId, null);
    store.setInteractionMode(threadId, null);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });
});

describe("composerDraftStore setModelOptions", () => {
  const threadId = ThreadId.makeUnsafe("thread-model-options");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it("treats reordered model option keys as unchanged", () => {
    const store = useComposerDraftStore.getState();

    store.setModelOptions(threadId, {
      claudeAgent: {
        effort: "max",
        fastMode: true,
      },
    });
    const firstDraft = useComposerDraftStore.getState().draftsByThreadId[threadId];

    store.setModelOptions(threadId, {
      claudeAgent: {
        fastMode: true,
        effort: "max",
      },
    });
    const secondDraft = useComposerDraftStore.getState().draftsByThreadId[threadId];

    expect(secondDraft).toBe(firstDraft);
  });
});

describe("composerDraftStore providers beyond the original whitelist", () => {
  const threadId = ThreadId.makeUnsafe("thread-extra-providers");

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
  });

  it.each([
    { provider: "antigravity", id: "thinking", first: "xhigh", second: "low" },
    { provider: "pi", id: "thinking", first: "high", second: "low" },
    { provider: "muse", id: "reasoningEffort", first: "high", second: "low" },
  ] as const)(
    "stores and updates the $provider $id selection",
    ({ provider, id, first, second }) => {
      const store = useComposerDraftStore.getState();
      const driver = ProviderDriverKind.make(provider);

      store.setProviderModelOptions(threadId, driver, [{ id, value: first }]);
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.modelOptions).toEqual({
        [provider]: { [id]: first },
      });

      store.setProviderModelOptions(threadId, driver, [{ id, value: second }]);
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.modelOptions).toEqual({
        [provider]: { [id]: second },
      });
    },
  );

  it("keeps an Antigravity provider selection", () => {
    useComposerDraftStore.getState().setProvider(threadId, "antigravity");

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.provider).toBe(
      "antigravity",
    );
  });

  it("keeps the Antigravity provider and thinking level across hydration", () => {
    const merged = useComposerDraftStore.persist.getOptions().merge!(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "keep draft",
            provider: "antigravity",
            model: "gemini-4-neon",
            modelOptions: { antigravity: { thinking: "xhigh" } },
          },
        },
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(merged.draftsByThreadId[threadId]).toMatchObject({
      provider: "antigravity",
      modelOptions: { antigravity: { thinking: "xhigh" } },
    });
  });

  it("keeps the Antigravity provider and thinking level through a prompt stash", async () => {
    const projectId = ProjectId.makeUnsafe("project-extra-providers");
    setComposerDraftBaseStorageForTesting(createMockStorage());
    useComposerDraftStore.setState({ promptStashes: [] });
    try {
      const store = useComposerDraftStore.getState();
      store.setPrompt(threadId, "Plan the migration");
      store.setProvider(threadId, "antigravity");
      store.setProviderModelOptions(threadId, ProviderDriverKind.make("antigravity"), [
        { id: "thinking", value: "xhigh" },
      ]);

      const saved = await store.stashPromptDraft({
        threadId,
        projectId,
        workspaceRoot: "/repo",
      });
      expect(saved.status).toBe("stored");
      expect(useComposerDraftStore.getState().promptStashes[0]?.draft).toMatchObject({
        provider: "antigravity",
        modelOptions: { antigravity: { thinking: "xhigh" } },
      });

      // Round-trip through persistence so the stash parser runs too.
      const persistOptions = useComposerDraftStore.persist.getOptions();
      useComposerDraftStore.setState(
        persistOptions.merge!(
          persistOptions.partialize!(useComposerDraftStore.getState()),
          useComposerDraftStore.getInitialState(),
        ),
      );
      store.setProvider(threadId, "codex");
      store.setModelOptions(threadId, null);

      const stashId = useComposerDraftStore.getState().promptStashes[0]!.id;
      expect(
        await useComposerDraftStore.getState().restorePromptStash({
          stashId,
          threadId,
          projectId,
          workspaceRoots: ["/repo"],
        }),
      ).toMatchObject({ status: "restored" });
      expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
        prompt: "Plan the migration",
        provider: "antigravity",
        modelOptions: { antigravity: { thinking: "xhigh" } },
      });
    } finally {
      resetComposerDraftBaseStorageForTesting();
    }
  });
});

// ---------------------------------------------------------------------------
// createDebouncedStorage
// ---------------------------------------------------------------------------

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((name: string) => store.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    removeItem: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
}

describe("deferred draft serialization", () => {
  const threadId = ThreadId.makeUnsafe("thread-deferred-serialization");

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetComposerDraftBaseStorageForTesting();
    vi.useRealTimers();
  });

  it("writes once per debounce window across 20 rapid prompt edits", () => {
    const baseStorage = createMockStorage();
    setComposerDraftBaseStorageForTesting(baseStorage);
    for (let index = 1; index <= 20; index += 1) {
      useComposerDraftStore.getState().setPrompt(threadId, "x".repeat(index));
    }
    expect(baseStorage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(baseStorage.setItem).toHaveBeenCalledTimes(1);
    const written = JSON.parse(baseStorage.setItem.mock.calls[0]![1]) as {
      state: { draftsByThreadId: Record<string, { prompt: string }> };
    };
    expect(written.state.draftsByThreadId[threadId]?.prompt).toBe("x".repeat(20));
  });

  it("keeps a draft that holds only recovered rewind ids", () => {
    const baseStorage = createMockStorage();
    setComposerDraftBaseStorageForTesting(baseStorage);
    const store = useComposerDraftStore.getState();
    store.placeRecoveredPrompt(threadId, "rewind-op-1", "recovered prompt");
    store.setPrompt(threadId, "");
    vi.advanceTimersByTime(300);
    const written = JSON.parse(baseStorage.setItem.mock.calls.at(-1)![1]) as {
      state: { draftsByThreadId: Record<string, { recoveredRewindOperationIds?: string[] }> };
    };
    expect(written.state.draftsByThreadId[threadId]?.recoveredRewindOperationIds).toEqual([
      "rewind-op-1",
    ]);
  });

  it("serializes only when the write fires, and lazily for pendingValue", () => {
    const base = createMockStorage();
    const serialize = vi.fn((value: { text: string }) => JSON.stringify(value));
    const storage = createDeferredStorage(base, serialize);
    for (let index = 0; index < 20; index += 1) storage.setItem("key", { text: `v${index}` });
    expect(serialize).not.toHaveBeenCalled();

    expect(storage.pendingValue()).toBe('{"text":"v19"}');
    expect(storage.pendingValue("key")).toBe('{"text":"v19"}');
    expect(serialize).toHaveBeenCalledTimes(1);

    storage.flush();
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", '{"text":"v19"}');
    expect(storage.pendingValue()).toBeNull();
  });

  it("keeps an independent debouncer per name", () => {
    const base = createMockStorage();
    const storage = createDeferredStorage(base, (value: string) => value);
    storage.setItem("a", "a1");
    vi.advanceTimersByTime(200);
    storage.setItem("b", "b1");
    vi.advanceTimersByTime(100);
    expect(base.setItem.mock.calls).toEqual([["a", "a1"]]);
    vi.advanceTimersByTime(200);
    expect(base.setItem.mock.calls).toEqual([
      ["a", "a1"],
      ["b", "b1"],
    ]);
  });

  it("reports a failed serialization instead of throwing from the timer", () => {
    const base = createMockStorage();
    const storage = createDeferredStorage(base, () => {
      throw new Error("quota exceeded");
    });
    storage.setItem("key", "value");
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    expect(base.setItem).not.toHaveBeenCalled();
  });
});

describe("createDebouncedStorage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delegates getItem immediately", () => {
    const base = createMockStorage();
    base.getItem.mockReturnValueOnce("value");
    const storage = createDebouncedStorage(base);

    expect(storage.getItem("key")).toBe("value");
    expect(base.getItem).toHaveBeenCalledWith("key");
  });

  it("does not write to base storage until the debounce fires", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(299);
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v1");
  });

  it("only writes the last value when setItem is called rapidly", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.setItem("key", "v2");
    storage.setItem("key", "v3");

    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v3");
  });

  it("removeItem cancels a pending setItem write", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");

    vi.advanceTimersByTime(300);
    expect(base.setItem).not.toHaveBeenCalled();
    expect(base.removeItem).toHaveBeenCalledWith("key");
  });

  it("flush writes the pending value immediately", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    storage.flush();
    expect(base.setItem).toHaveBeenCalledWith("key", "v1");

    // Timer should be cancelled; no duplicate write.
    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
  });

  it("flush is a no-op when nothing is pending", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.flush();
    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("flush after removeItem is a no-op", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");
    storage.flush();

    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("setItem works normally after removeItem cancels a pending write", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");
    storage.setItem("key", "v2");

    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v2");
  });
});

describe("mergePersistedRecords", () => {
  it("keeps an unsaved local entry while accepting unrelated remote-window changes", () => {
    const base = {
      "thread-a": { prompt: "saved in A" },
      "thread-b": { prompt: "saved in B" },
    };
    const local = {
      ...base,
      "thread-a": { prompt: "typing in A" },
    };
    const remote = {
      ...base,
      "thread-b": { prompt: "saved by window B" },
      "thread-c": { prompt: "created by window B" },
    };

    expect(mergePersistedRecords(base, local, remote)).toEqual({
      "thread-a": { prompt: "typing in A" },
      "thread-b": { prompt: "saved by window B" },
      "thread-c": { prompt: "created by window B" },
    });
  });
});

beforeEach(() => setServerBootstrap(serverBootstrapFixture));

it("returns a visible import failure before welcome metadata arrives", async () => {
  resetProtocolStateForTests();
  const result = await useComposerDraftStore
    .getState()
    .importImages(ThreadId.makeUnsafe("not-ready"), [
      new File(["image"], "clipboard.png", { type: "image/png" }),
    ]);
  expect(result.imported).toEqual([]);
  expect(result.failures).toEqual([
    {
      name: "clipboard.png",
      message: expect.stringContaining("Waiting for server upload capabilities"),
    },
  ]);
});
