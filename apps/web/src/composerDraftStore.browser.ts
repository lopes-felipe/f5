import { ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it } from "vitest";
import {
  clearPromotedDraftThreads,
  COMPOSER_DRAFT_STORAGE_KEY,
  flushComposerDraftPersistence,
  settleDraftThreadPromotion,
  useComposerDraftStore,
} from "./composerDraftStore";
import { useContinuationLinks } from "./continuationLinks";

afterEach(() => {
  useContinuationLinks.setState({ links: [] });
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  flushComposerDraftPersistence();
  localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
});

it("keeps a recovering origin across an unrelated storage event until admission", async () => {
  const store = useComposerDraftStore.getState();
  const id = ThreadId.make("recovering");
  const projectId = ProjectId.make("project");
  const origin = { scope: "local", threadId: ThreadId.make("source") };
  const shell = { id, projectId, latestTurn: null, messages: [] };
  store.setProjectDraftThreadId(projectId, id);
  store.setPrompt(id, "[Source](f5://thread/source)");
  store.setDraftThreadContext(id, { continuedFrom: origin, promoting: true });
  store.clearComposerContent(id);
  store.setPrompt(ThreadId.make("unrelated"), "before");
  flushComposerDraftPersistence();
  await useComposerDraftStore.persist.rehydrate();
  clearPromotedDraftThreads([shell]);
  expect(store.getDraftThread(id)?.promoting).toBeUndefined();
  const oldValue = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;
  const remote = JSON.parse(oldValue);
  remote.state.draftsByThreadId.unrelated.prompt = "after";
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: COMPOSER_DRAFT_STORAGE_KEY,
      oldValue,
      newValue: JSON.stringify(remote),
    }),
  );
  expect(store.getDraftThread(id)?.continuedFrom).toEqual(origin);
  expect(useContinuationLinks.getState().links).toEqual([]);
  clearPromotedDraftThreads([shell], id);
  expect(useContinuationLinks.getState().links).toEqual([{ ...origin, child: "thread:" + id }]);
});

it.each(["clear", "unlink", "unlink during settings edit", "remove locally"])(
  "keeps the winning prompt and its origin together after a concurrent edit and %s",
  (action) => {
    const store = useComposerDraftStore.getState();
    const id = ThreadId.make("draft");
    const origin = { scope: "local", threadId: ThreadId.make("source") };
    const reference = "[Source](f5://thread/source)";
    store.setProjectDraftThreadId(ProjectId.make("project"), id);
    store.setPrompt(id, reference);
    store.setDraftThreadContext(id, { continuedFrom: origin });
    flushComposerDraftPersistence();
    const oldValue = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;
    const remote = JSON.parse(oldValue);
    delete remote.state.draftThreadsByThreadId[id].continuedFrom;
    if (!action.startsWith("unlink")) delete remote.state.draftsByThreadId[id];
    if (action === "unlink during settings edit") {
      store.setDraftThreadContext(id, { runtimeMode: "full-access" });
    }
    const edited = action === "remove locally" ? "New topic" : reference + " edited";
    store.setPrompt(id, edited);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: COMPOSER_DRAFT_STORAGE_KEY,
        oldValue,
        newValue: JSON.stringify(remote),
      }),
    );
    expect(useComposerDraftStore.getState().draftsByThreadId[id]?.prompt).toBe(edited);
    expect(store.getDraftThread(id)?.continuedFrom).toEqual(
      action === "clear" ? origin : undefined,
    );
    store.setDraftThreadContext(id, { promoting: true });
    settleDraftThreadPromotion(id, "accepted", true);
    expect(useContinuationLinks.getState().links).toEqual(
      action === "clear" ? [{ ...origin, child: "thread:" + id }] : [],
    );
  },
);

it.each(["send", "delete chip", "clear composer"])(
  "reconciles an empty draft from another window after %s",
  async (action) => {
    const sending = action === "send";
    const store = useComposerDraftStore.getState();
    const id = ThreadId.make("draft");
    const projectId = ProjectId.make("project");
    const origin = { scope: "local", threadId: ThreadId.make("source") };
    store.setProjectDraftThreadId(projectId, id);
    store.setPrompt(id, "[Source](f5://thread/source)");
    store.setDraftThreadContext(id, { continuedFrom: origin });
    flushComposerDraftPersistence();
    const oldValue = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;

    // Capture the sending window's actual serialized state, then reset to the other window.
    if (sending) store.setDraftThreadContext(id, { promoting: true });
    if (action === "delete chip") store.setPrompt(id, "");
    else store.clearComposerContent(id);
    flushComposerDraftPersistence();
    const newValue = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;
    localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, oldValue);
    await useComposerDraftStore.persist.rehydrate();
    store.setDraftThreadContext(id, { runtimeMode: "full-access" });
    window.dispatchEvent(
      new StorageEvent("storage", { key: COMPOSER_DRAFT_STORAGE_KEY, oldValue, newValue }),
    );
    expect(useComposerDraftStore.getState().draftsByThreadId[id]?.prompt ?? "").toBe("");
    expect(store.getDraftThread(id)?.runtimeMode).toBe("full-access");
    expect(store.getDraftThread(id)?.promoting).toBeUndefined();
    expect(store.getDraftThread(id)?.continuedFrom).toEqual(sending ? origin : undefined);
    expect(useContinuationLinks.getState().links).toEqual([]);
    flushComposerDraftPersistence();
    await useComposerDraftStore.persist.rehydrate();
    clearPromotedDraftThreads([{ id, projectId, latestTurn: null, messages: [{ role: "user" }] }]);
    expect(useContinuationLinks.getState().links).toEqual(
      sending ? [{ ...origin, child: "thread:" + id }] : [],
    );
  },
);

it.each([
  { keep: false, promoting: false },
  { keep: true, promoting: false },
  { keep: false, promoting: true },
])("reconciles the source chip on a cross-tab merge %o", ({ keep, promoting }) => {
  const store = useComposerDraftStore.getState();
  const id = ThreadId.make("draft");
  const origin = { scope: "local", threadId: ThreadId.make("source") };
  const reference = "[Source](f5://thread/source)";
  store.setProjectDraftThreadId(ProjectId.make("project"), id, { runtimeMode: "auto" });
  store.setPrompt(id, reference);
  store.setDraftThreadContext(id, { continuedFrom: origin });
  flushComposerDraftPersistence();
  const oldValue = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!;
  const remote = JSON.parse(oldValue);
  const prompt = keep ? reference + " edited" : "edited";
  remote.state.draftsByThreadId[id].prompt = prompt;
  if (!keep) delete remote.state.draftThreadsByThreadId[id].continuedFrom;
  store.setDraftThreadContext(id, { runtimeMode: "full-access", promoting });
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: COMPOSER_DRAFT_STORAGE_KEY,
      oldValue,
      newValue: JSON.stringify(remote),
    }),
  );
  expect(useComposerDraftStore.getState().draftsByThreadId[id]?.prompt).toBe(prompt);
  expect(store.getDraftThread(id)?.runtimeMode).toBe("full-access");
  expect(store.getDraftThread(id)?.continuedFrom).toEqual(keep || promoting ? origin : undefined);
  if (promoting) expect(store.getDraftThread(id)?.promoting).toBe(true);
});
