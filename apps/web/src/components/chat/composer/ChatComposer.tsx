import { useComposerScrollCollapse } from "./useComposerScrollCollapse";
import { AttachmentImage } from "../../AttachmentImage";
import { useComposerExpandBudget } from "./useComposerExpandBudget";
import { composerAttachmentStatus } from "~/lib/attachmentValidation";
import { getAttachmentUploadState, subscribeAttachmentUploads } from "~/lib/attachmentUploadQueue";
import { AttachmentUploadProgress } from "./AttachmentUploadProgress";
import { NO_PREPARING_COMPOSER_IMAGES, useComposerDraftStore } from "~/composerDraftStore";
import { PopupFocusContext, PopupOwnerAttributesContext } from "~/components/ui/popupFocus";
import { EXPANDED_COMPOSER_ATTRIBUTE } from "~/keybindings";
import { type ComposerMention, insertComposerMentionTrigger } from "~/composer-editor-mentions";
import { recallComposerMentions } from "~/composerMentionHistoryStore";
import { collapseExpandedComposerCursor } from "~/composer-logic";
import { type AppSettings, useAppSettingsSelector } from "~/appSettings";
import { ComposerUsageLimits } from "../../usage/ComposerUsageLimits";
import { useEffect, useLayoutEffect, useRef, useId, useState, useSyncExternalStore } from "react";
import { usePendingQuestion } from "./usePendingQuestion";
import { buildPendingUserInputAnswers } from "~/pendingUserInput";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { isKeyboardEventComposing } from "~/lib/keyboardComposition";
import { hasVisibleFocusPopup } from "~/lib/keyboardFocus";
import { useStableCallback } from "~/hooks/useStableCallback";
import { stepPromptHistory, type PromptHistoryPosition } from "./promptHistory";
import type * as React from "react";
import { proposedPlanTitle } from "~/proposedPlan";
import { basenameOfPath } from "~/vscode-icons";
import {
  AtSignIcon,
  CircleAlertIcon,
  Maximize2Icon,
  Minimize2Icon,
  PaperclipIcon,
  XIcon,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { relativePathForDisplay } from "~/lib/attachedFiles";
import { ComposerPromptEditor } from "~/components/ComposerPromptEditor";
import { buildExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { findSnapshotContext } from "~/lib/snapshotClipboard";
import { CopySnapshotButton } from "../CopySnapshotButton";
import {
  ComposerCommandMenu,
  composerCommandMenuEmptyText,
  composerSuggestionOptionId,
} from "~/components/chat/ComposerCommandMenu";
import { ComposerPendingUserInputPanel } from "~/components/chat/ComposerPendingUserInputPanel";
import { ComposerPlanFollowUpBanner } from "~/components/chat/ComposerPlanFollowUpBanner";
import {
  ComposerProviderHandoffBanner,
  ComposerProviderUnavailableBanner,
  type ProviderHandoffEndpoint,
} from "~/components/chat/ComposerProviderHandoffBanner";
import { FileChip } from "~/components/chat/FileChip";
import type {
  ComposerAttachments,
  ComposerProjectPickerControls,
  ComposerModeControls,
  ComposerModelControls,
  ComposerPendingInteraction,
  ComposerSendControls,
} from "./composerControls";
import { ComposerFooterControls } from "./ComposerFooterControls";
import { ComposerPrimaryAction } from "./ComposerPrimaryAction";
import { ContextMeter } from "./ContextMeter";
import type { PromptCacheMeterView } from "../../../lib/useThreadCacheTurns";
import { useFreshSessionStore } from "../../../freshSessionStore";
import { contextUsageSummaryLine, type ComposerTokenUsage } from "./contextMeter.logic";
import { composerSendShortcutLabel } from "./sendShortcut";
import { isMacPlatform } from "~/lib/utils";
import { useReducedMotion } from "../../../hooks/useReducedMotion";

/** Stamped on composer popups while expanded; one object so open popups don't re-render. */
const EXPANDED_POPUP_OWNER_ATTRIBUTES = { [EXPANDED_COMPOSER_ATTRIBUTE]: "true" } as const;

export interface ChatComposerProps {
  redesignEnabled: boolean;
  getTimeline: () => HTMLElement | null;
  composerFormRef: React.RefObject<HTMLFormElement | null>;
  composerEditorRef: React.RefObject<
    import("~/components/ComposerPromptEditor").ComposerPromptEditorHandle | null
  >;
  threadId: import("@t3tools/contracts").ThreadId;
  activeThread: import("~/types").Thread;
  activeProject: import("~/types").Project | undefined;
  resolvedTheme: "light" | "dark";
  hasComposerHeader: boolean;
  /** The next send switches provider instances with a context handoff. */
  pendingProviderHandoff?: {
    readonly from: ProviderHandoffEndpoint;
    readonly to: ProviderHandoffEndpoint;
  } | null;
  /** The started thread's selected provider cannot take the next send. */
  unavailableProviderSelection?: { readonly name: string; readonly reason: string } | null;
  isComposerFooterCompact: boolean;

  prompt: string;
  mentions: readonly ComposerMention[];
  composerCursor: number;
  onPromptChange: (
    nextPrompt: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
    mentions: readonly ComposerMention[],
    options?: { suppressAutocomplete?: boolean },
  ) => void;
  onComposerCommandKey: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab" | "Escape",
    event: KeyboardEvent,
  ) => boolean;

  composerMenuOpen: boolean;
  composerMenuItems: import("~/components/chat/ComposerCommandMenu").ComposerCommandItem[];
  isComposerMenuLoading: boolean;
  composerTriggerKind: import("~/composer-logic").ComposerTriggerKind | null;
  activeComposerMenuItem:
    | import("~/components/chat/ComposerCommandMenu").ComposerCommandItem
    | null;
  onComposerMenuItemHighlighted: (itemId: string | null) => void;
  onSelectComposerItem: (
    item: import("~/components/chat/ComposerCommandMenu").ComposerCommandItem,
  ) => void;

  tokenUsage: ComposerTokenUsage;
  /** The thread's prompt cache history for the context meter; null hides it. */
  promptCache?: PromptCacheMeterView | null;
  pendingInteraction: ComposerPendingInteraction;
  onEditorFocus?: () => void;
  onEditorBlur?: () => void;
  modelControls: ComposerModelControls;
  modeControls: ComposerModeControls;
  sendControls: ComposerSendControls;
  attachments: ComposerAttachments;
  projectPicker?: ComposerProjectPickerControls | undefined;
}

const EDITOR_SELECTOR = '[data-testid="composer-editor"]';
/** Attachments shown before "Show all N attachments". */
const ATTACHMENT_PREVIEW_LIMIT = 6;
/** A draft this long, or with this many line breaks, offers the expand toggle. */
const EXPAND_TOGGLE_MIN_CHARS = 280;
const EXPAND_TOGGLE_MIN_NEWLINES = 3;

function hasAtLeastNewlines(text: string, count: number): boolean {
  let found = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    found += 1;
    if (found >= count) return true;
  }
  return false;
}

// Only these settings re-render the composer; other setting writes keep the selection.
function selectComposerSettings(settings: AppSettings) {
  return {
    composerRichTextEnabled: settings.composerRichTextEnabled,
    sendShortcut: settings.sendShortcut,
    persistentUsageLimits: settings.persistentUsageLimits,
  };
}

export function ChatComposer({
  redesignEnabled,
  getTimeline,
  composerFormRef,
  composerEditorRef,
  threadId,
  activeThread,
  activeProject,
  resolvedTheme,
  hasComposerHeader,
  pendingProviderHandoff,
  unavailableProviderSelection,
  isComposerFooterCompact,
  prompt,
  mentions,
  composerCursor,
  onPromptChange,
  onComposerCommandKey,
  composerMenuOpen,
  composerMenuItems,
  isComposerMenuLoading,
  composerTriggerKind,
  activeComposerMenuItem,
  onComposerMenuItemHighlighted,
  onSelectComposerItem,
  tokenUsage,
  promptCache = null,
  pendingInteraction,
  onEditorFocus,
  onEditorBlur,
  modelControls,
  modeControls,
  sendControls,
  attachments,
  projectPicker,
}: ChatComposerProps) {
  const settings = useAppSettingsSelector(selectComposerSettings);
  const attachmentTrayId = useId();
  const composerEditorId = `${useId()}-editor`;
  const composerSuggestionListId = `${useId()}-suggestions`;
  const historyPosition = useRef<PromptHistoryPosition | null>(null);
  const sendShortcutLabel = composerSendShortcutLabel(
    settings.sendShortcut,
    prompt,
    isMacPlatform(navigator.platform),
  );
  const contextSummary = isComposerFooterCompact ? contextUsageSummaryLine(tokenUsage) : null;
  const {
    activePendingApproval,
    pendingUserInputs,
    respondingRequestIds,
    isComposerApprovalState,
  } = pendingInteraction;
  const pendingRequest = pendingUserInputs[0] ?? null;
  const {
    answers,
    index,
    progress: activePendingProgress,
  } = usePendingQuestion(threadId, pendingRequest);
  const pendingText = activePendingProgress?.customAnswer;
  const pendingQuestionKey =
    pendingRequest && activePendingProgress
      ? JSON.stringify([pendingRequest.requestId, activePendingProgress.activeQuestion?.id])
      : null;
  const [pendingCursor, setPendingCursor] = useState<{
    key: string;
    value: string;
    cursor: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (pendingText !== undefined) pendingInteraction.onSyncPendingAnswer(pendingText);
  }, [pendingText, pendingQuestionKey, pendingInteraction.onSyncPendingAnswer]);
  const editorCursor =
    pendingText === undefined
      ? composerCursor
      : pendingCursor?.key === pendingQuestionKey && pendingCursor?.value === pendingText
        ? pendingCursor.cursor
        : collapseExpandedComposerCursor(
            pendingText,
            pendingText.length,
            activePendingProgress?.activeDraft?.mentions,
          );
  const onEditorChange = useStableCallback<Parameters<ChatComposerProps["onPromptChange"]>, void>(
    (...args) => {
      if (pendingQuestionKey !== null) {
        setPendingCursor({ key: pendingQuestionKey, value: args[0], cursor: args[1] });
      }
      onPromptChange(...args);
    },
  );
  const isComposerQuestionState = !activePendingApproval && pendingUserInputs.length > 0;
  const freshArm = useFreshSessionStore((state) => state.arms[threadId]);
  // The editor points at the highlighted option only while the list is on screen.
  const composerSuggestionsVisible = composerMenuOpen && !isComposerApprovalState;
  const { interactionMode, showPlanFollowUpPrompt, activeProposedPlan } = modeControls;
  const { isPendingTurnDispatchBlocked, phase, revertInProgress } = sendControls;
  const {
    composerImages,
    isDragOverComposer,
    composerFilePaths,
    composerTerminalContexts,
    removeComposerImage,
    removeComposerFilePath,
  } = attachments;
  const dropLabel =
    attachments.composerDropKind === "reference" ? "Drop to mention" : "Drop files to attach";
  const preparingComposerImages = useComposerDraftStore(
    (store) => store.imageImportsByThreadId[threadId]?.preparing ?? NO_PREPARING_COMPOSER_IMAGES,
  );
  const attachmentCount = composerImages.length + composerFilePaths.length;
  const attachmentStatus = composerAttachmentStatus(composerImages, modelControls.selectedProvider);
  const attachmentUploadFailed = useSyncExternalStore(
    subscribeAttachmentUploads,
    () => composerImages.some((image) => getAttachmentUploadState(image.file)?.status === "failed"),
    () => false,
  );
  const [showAllAttachments, setShowAllAttachments] = useState(false);
  // Warnings stay in view: the disclosure opens itself while one needs attention.
  const attachmentsNeedAttention =
    !!attachmentStatus.error ||
    !!attachmentStatus.notice ||
    attachmentUploadFailed ||
    attachments.nonPersistedComposerImageIdSet.size > 0;
  const attachmentsDisclosed =
    showAllAttachments || attachmentsNeedAttention || attachmentCount <= ATTACHMENT_PREVIEW_LIMIT;
  const visibleComposerImages = attachmentsDisclosed
    ? composerImages
    : composerImages.slice(0, ATTACHMENT_PREVIEW_LIMIT);
  const visibleComposerFilePaths = attachmentsDisclosed
    ? composerFilePaths
    : composerFilePaths.slice(0, ATTACHMENT_PREVIEW_LIMIT - visibleComposerImages.length);

  // The expanded editor is a per-thread, never-persisted view state. It ends
  // (without touching the draft) when the draft empties, the room for it goes
  // away, or the composer turns into an approval or question surface.
  const expandBudget = useComposerExpandBudget(composerFormRef);
  const [expandedFor, setExpandedFor] = useState<import("@t3tools/contracts").ThreadId | null>(
    null,
  );
  if (
    expandedFor !== null &&
    (expandedFor !== threadId ||
      prompt.length === 0 ||
      expandBudget === null ||
      isComposerApprovalState ||
      pendingUserInputs.length > 0)
  ) {
    setExpandedFor(null);
  }
  const expanded =
    expandedFor === threadId &&
    prompt.length > 0 &&
    expandBudget !== null &&
    !isComposerApprovalState &&
    pendingUserInputs.length === 0;

  // Opt-in redesign: a resting composer collapses on timeline scroll. Never
  // while something needs the editor (errors, menus, drafts being prepared,
  // approvals, questions, the plan follow-up, an expanded editor).
  // Collapsing on scroll replaced its opt-out setting; reduced motion keeps it still.
  const reducedMotion = useReducedMotion();
  const { collapsed, expand } = useComposerScrollCollapse({
    enabled: redesignEnabled && sendControls.isServerThread && !reducedMotion,
    threadId,
    blocked:
      expanded ||
      // Errors, limit notices, failed uploads and unsaved images stay in view.
      attachmentsNeedAttention ||
      composerMenuOpen ||
      isDragOverComposer ||
      sendControls.isPreparingWorktree ||
      !!activePendingApproval ||
      pendingUserInputs.length > 0 ||
      showPlanFollowUpPrompt ||
      sendControls.pendingComposerImageImportCount > 0,
    formRef: composerFormRef,
    getTimeline,
  });

  useEffect(() => {
    // Startup diagnostics: the desktop main process logs only the first marker per window.
    window.desktopBridge?.markStartup?.("composer-ready");
  }, []);

  useEffect(() => {
    const focus = () => {
      const active = document.activeElement;
      if (
        collapsed ||
        isComposerApprovalState ||
        isPendingTurnDispatchBlocked ||
        // Refocusing an already focused editor collapses its live selection
        // to the saved cursor. Window activation must leave that selection alone.
        active?.matches(EDITOR_SELECTOR) ||
        hasVisibleFocusPopup() ||
        (active && active !== document.body && !composerFormRef.current?.contains(active))
      )
        return;
      composerEditorRef.current?.focus();
    };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [
    collapsed,
    composerEditorRef,
    composerFormRef,
    isComposerApprovalState,
    isPendingTurnDispatchBlocked,
  ]);

  // Escape order: an open composer popup closes itself (it holds focus), then
  // ChatView dismisses suggestions, then an expanded editor shrinks.
  const handleCommandKey = useStableCallback<
    Parameters<ChatComposerProps["onComposerCommandKey"]>,
    boolean
  >((key, event) => {
    if (key === "Escape" && isKeyboardEventComposing(event)) return false;
    if (onComposerCommandKey(key, event)) return true;
    if (key === "Escape" && expanded) {
      setExpandedFor(null);
      return true;
    }
    if (
      (key !== "ArrowUp" && key !== "ArrowDown") ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isKeyboardEventComposing(event) ||
      pendingUserInputs.length > 0 ||
      isComposerApprovalState ||
      composerMenuOpen ||
      isPendingTurnDispatchBlocked
    )
      return false;
    const current = composerEditorRef.current?.readSnapshot();
    if (!current) return false;
    const beforeCursor = current.value.slice(0, current.expandedCursor);
    const afterCursor = current.value.slice(current.expandedCursor);
    if (key === "ArrowUp" ? /[\r\n]/.test(beforeCursor) : /[\r\n]/.test(afterCursor)) return false;
    const result = stepPromptHistory({
      threadId,
      messages: activeThread.messages,
      position: historyPosition.current,
      prompt: current.value,
      direction: key === "ArrowUp" ? "up" : "down",
    });
    if (!result) return false;
    historyPosition.current = result.position;
    const restoredMentions = result.position
      ? recallComposerMentions(threadId, result.position.messageId, result.prompt)
      : [];
    onPromptChange(
      result.prompt,
      collapseExpandedComposerCursor(result.prompt, result.prompt.length, restoredMentions),
      result.prompt.length,
      false,
      current.terminalContextIds,
      restoredMentions,
      { suppressAutocomplete: true },
    );
    return true;
  });

  // Insert "@" at the caret so the file autocomplete opens, as if typed.
  const handleMentionFile = useStableCallback(() => {
    const current = composerEditorRef.current?.readSnapshot();
    if (!current) return;
    const next = insertComposerMentionTrigger(
      current.value,
      current.expandedCursor,
      current.mentions,
    );
    const nextCursor = collapseExpandedComposerCursor(
      next.value,
      next.expandedCursor,
      next.mentions,
    );
    onEditorChange(
      next.value,
      nextCursor,
      next.expandedCursor,
      false,
      current.terminalContextIds,
      next.mentions,
    );
    composerEditorRef.current?.focusAt(nextCursor);
  });

  const expandToggleVisible =
    expandBudget !== null &&
    !collapsed &&
    !isComposerApprovalState &&
    pendingUserInputs.length === 0 &&
    (expanded ||
      prompt.length >= EXPAND_TOGGLE_MIN_CHARS ||
      hasAtLeastNewlines(prompt, EXPAND_TOGGLE_MIN_NEWLINES));
  const toggleExpanded = useStableCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    setExpandedFor(expanded ? null : threadId);
    // A pointer press never took focus (see onMouseDown), so the editor kept its
    // selection. Keyboard activation moved focus here: hand it back without
    // moving the caret, which restores the editor's own selection.
    if (event.detail === 0) {
      composerFormRef.current
        ?.querySelector<HTMLElement>(EDITOR_SELECTOR)
        ?.focus({ preventScroll: true });
    }
  });

  return (
    <PopupOwnerAttributesContext value={expanded ? EXPANDED_POPUP_OWNER_ATTRIBUTES : undefined}>
      <PopupFocusContext
        value={() => {
          const active = document.activeElement;
          if (
            !active ||
            active === document.body ||
            composerFormRef.current?.contains(active) ||
            active.closest(
              '[data-slot="menu-popup"], [data-slot="popover-popup"], [data-slot="combobox-popup"]',
            )
          ) {
            composerEditorRef.current?.focus();
          }
          return false;
        }}
      >
        <form
          ref={composerFormRef}
          onSubmit={sendControls.onSend}
          className={cn(
            "mx-auto w-full min-w-0 max-w-(--chat-content-max-width) shrink-0",
            isComposerQuestionState && "flex min-h-0 shrink flex-col",
          )}
          aria-label={collapsed ? "Message composer (collapsed)" : "Message composer"}
          data-chat-composer-form="true"
          onFocusCapture={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest('[data-testid="composer-editor"]')
            )
              onEditorFocus?.();
          }}
          onBlurCapture={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest('[data-testid="composer-editor"]')
            )
              onEditorBlur?.();
          }}
          data-composer-collapsed={collapsed ? "true" : "false"}
          {...(expanded ? { [EXPANDED_COMPOSER_ATTRIBUTE]: "true" } : {})}
          style={
            expanded
              ? ({ "--composer-editor-max-height": `${expandBudget}px` } as React.CSSProperties)
              : undefined
          }
        >
          {settings.persistentUsageLimits ? (
            <section className="mb-2 space-y-2 rounded-lg border p-3" aria-label="Usage">
              <ComposerUsageLimits threadId={threadId} persistent />
              {contextUsageSummaryLine(tokenUsage) ? (
                <p className="text-xs text-muted-foreground">
                  {contextUsageSummaryLine(tokenUsage)}
                </p>
              ) : null}
            </section>
          ) : null}
          <div
            data-chat-composer-shell="true"
            className={cn(
              "group relative rounded-xl border bg-card shadow-lg/5 transition-[border-color,box-shadow,background-color] duration-(--duration-fast)",
              isComposerQuestionState && "flex min-h-0 flex-col",
              isDragOverComposer
                ? "border-primary/70 bg-accent/30"
                : isComposerApprovalState
                  ? "border-warning/50 ring-1 ring-warning/40"
                  : interactionMode === "plan"
                    ? "border-warning/40 focus-within:border-warning/70"
                    : "border-border focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/15",
            )}
            onDragEnterCapture={attachments.onComposerFileMentionDragEnterCapture}
            onDragOverCapture={attachments.onComposerFileMentionDragOverCapture}
            onDragLeaveCapture={attachments.onComposerFileMentionDragLeaveCapture}
            onDropCapture={attachments.onComposerFileMentionDropCapture}
          >
            <div role="status" aria-atomic="true" className="sr-only">
              {isDragOverComposer ? dropLabel : ""}
            </div>
            {isDragOverComposer ? (
              <div
                aria-hidden="true"
                data-composer-drop-overlay=""
                data-drop-kind={attachments.composerDropKind}
                className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-card/90 text-sm font-medium text-foreground motion-safe:animate-fade-in"
              >
                {attachments.composerDropKind === "reference" ? (
                  <AtSignIcon className="size-4 text-primary" />
                ) : (
                  <PaperclipIcon className="size-4 text-primary" />
                )}
                {dropLabel}
              </div>
            ) : null}
            {freshArm ? (
              <div className="border-b border-border px-3 py-2 text-sm">
                The next message starts a new session without earlier context.
                <button
                  type="button"
                  className="ml-2 underline"
                  onClick={() => useFreshSessionStore.getState().consume(threadId, freshArm)}
                >
                  Cancel
                </button>
              </div>
            ) : null}
            {activeThread?.session?.extensionStatuses?.length ? (
              <div className="border-b border-border px-3 py-2 text-sm text-muted-foreground">
                <output>
                  Pi ·{" "}
                  {activeThread.session.extensionStatuses.map((status) => status.text).join(" · ")}
                </output>
              </div>
            ) : null}
            {pendingUserInputs.length > 0 ? (
              <div
                className="min-h-0 overflow-y-auto overscroll-contain rounded-t-[calc(var(--radius-xl)-1px)] border-b border-border bg-muted/40"
                data-composer-question-scroll=""
              >
                <ComposerPendingUserInputPanel
                  pendingUserInputs={pendingUserInputs}
                  cwd={threadWorkspaceCwd(activeThread, activeProject)}
                  respondingRequestIds={respondingRequestIds}
                  answers={answers}
                  questionIndex={index}
                  onSelectOption={pendingInteraction.onSelectActivePendingUserInputOption}
                  onToggleOption={pendingInteraction.onToggleActivePendingUserInputOption}
                  onAdvance={pendingInteraction.onAdvanceActivePendingUserInput}
                />
              </div>
            ) : showPlanFollowUpPrompt && activeProposedPlan ? (
              <div className="rounded-t-[calc(var(--radius-xl)-1px)] border-b border-border bg-muted/40">
                <ComposerPlanFollowUpBanner
                  key={activeProposedPlan.id}
                  planTitle={proposedPlanTitle(activeProposedPlan.planMarkdown) ?? null}
                />
              </div>
            ) : pendingProviderHandoff ? (
              <div className="rounded-t-[calc(var(--radius-xl)-1px)] border-b border-border bg-muted/40">
                <ComposerProviderHandoffBanner
                  from={pendingProviderHandoff.from}
                  to={pendingProviderHandoff.to}
                />
              </div>
            ) : unavailableProviderSelection ? (
              <div className="rounded-t-[calc(var(--radius-xl)-1px)] border-b border-border bg-muted/40">
                <ComposerProviderUnavailableBanner
                  name={unavailableProviderSelection.name}
                  reason={unavailableProviderSelection.reason}
                />
              </div>
            ) : null}

            {/* Textarea area: never remount the editor when its layout changes. */}
            <div
              data-composer-editor-area="true"
              className={cn(
                "relative px-3 pb-2 sm:px-4",
                isComposerQuestionState && "shrink-0",
                hasComposerHeader ? "pt-2.5 sm:pt-3" : "pt-3.5 sm:pt-4",
                expandToggleVisible && "pe-9 sm:pe-9",
              )}
            >
              {expandToggleVisible ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="absolute top-2 right-2 z-10 text-muted-foreground"
                        aria-label={expanded ? "Shrink editor" : "Expand editor"}
                        aria-expanded={expanded}
                        aria-controls={composerEditorId}
                        data-composer-expand-toggle=""
                        // Keeps focus (and the editor's selection) where it is.
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={toggleExpanded}
                      />
                    }
                  >
                    {expanded ? (
                      <Minimize2Icon aria-hidden="true" />
                    ) : (
                      <Maximize2Icon aria-hidden="true" />
                    )}
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {expanded ? "Shrink editor" : "Expand editor"}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              <div role="status" aria-atomic="true" className="sr-only">
                {composerSuggestionsVisible && composerMenuItems.length === 0
                  ? composerCommandMenuEmptyText(isComposerMenuLoading, composerTriggerKind)
                  : ""}
              </div>
              {composerSuggestionsVisible && (
                <div
                  data-composer-command-drawer={redesignEnabled || undefined}
                  className={cn(
                    "z-20 px-1",
                    redesignEnabled ? "relative" : "absolute inset-x-0 bottom-full mb-2",
                  )}
                >
                  <ComposerCommandMenu
                    listId={composerSuggestionListId}
                    items={composerMenuItems}
                    resolvedTheme={resolvedTheme}
                    isLoading={isComposerMenuLoading}
                    triggerKind={composerTriggerKind}
                    activeItemId={activeComposerMenuItem?.id ?? null}
                    onHighlightedItemChange={onComposerMenuItemHighlighted}
                    onSelect={onSelectComposerItem}
                  />
                </div>
              )}

              {!isComposerApprovalState && pendingUserInputs.length === 0 && (
                <div id={attachmentTrayId} data-composer-attachment-tray="true">
                  {(composerImages.length > 0 || preparingComposerImages.length > 0) && (
                    <div className="mb-3 flex flex-wrap gap-2">
                      {(() => {
                        const status = attachmentStatus;
                        return status.error || status.notice ? (
                          <p
                            role={status.error ? "alert" : "status"}
                            className="w-full text-xs text-muted-foreground"
                          >
                            {status.error ?? status.notice}
                          </p>
                        ) : null;
                      })()}
                      {/* One keyed list: a prepared image takes its placeholder's id, so the
                          tile and its thumbnail element survive the swap. */}
                      {[
                        ...visibleComposerImages.map((image) => ({
                          id: image.id,
                          name: image.name,
                          previewUrl: image.type === "image" ? image.previewUrl : null,
                          image,
                        })),
                        ...preparingComposerImages.map((preparing) => ({
                          id: preparing.id,
                          name: preparing.name,
                          previewUrl: preparing.previewUrl,
                          image: null,
                        })),
                      ].map(({ id, name, previewUrl, image }) => (
                        <div
                          key={id}
                          className="relative size-16 overflow-hidden rounded-lg border border-border bg-background focus-within:ring-2 focus-within:ring-ring"
                          title={name}
                          aria-busy={image ? undefined : true}
                        >
                          {previewUrl ? (
                            <button
                              type="button"
                              className={cn(
                                "h-full w-full outline-none",
                                image && "cursor-zoom-in",
                              )}
                              aria-label={image ? `Preview ${name}` : `Preparing ${name}`}
                              disabled={!image}
                              onContextMenu={(event) => {
                                if (!image || !attachments.usesCustomImageContextMenu) return;
                                event.preventDefault();
                                event.stopPropagation();
                                attachments.onImageActionMenu(
                                  {
                                    src: image.previewUrl,
                                    name: image.name,
                                    mimeType: image.mimeType,
                                    source: image.source,
                                    snapshotContext: findSnapshotContext(image, composerImages),
                                    ...(image.uploadId ? {} : { sourceBlob: image.file }),
                                  },
                                  { x: event.clientX, y: event.clientY },
                                );
                              }}
                              onClick={() => {
                                if (!image) return;
                                const preview = buildExpandedImagePreview(composerImages, image.id);
                                if (!preview) return;
                                attachments.setExpandedImage(preview);
                              }}
                            >
                              <AttachmentImage
                                name={name}
                                mimeType={image?.mimeType}
                                sourceBlob={image?.file}
                                src={previewUrl}
                                alt={name}
                                className="h-full w-full object-cover"
                                draggable={false}
                              />
                            </button>
                          ) : (
                            <div className="flex h-full w-full items-center justify-center overflow-hidden px-1 text-center text-2xs break-all text-muted-foreground">
                              <span className="line-clamp-3">{name}</span>
                            </div>
                          )}
                          {image?.source === "snapshot" && previewUrl ? (
                            <CopySnapshotButton
                              className="absolute left-1 top-1"
                              threadId={threadId}
                              item={{
                                src: previewUrl,
                                name: image.name,
                                mimeType: image.mimeType,
                                source: image.source,
                                sourceBlob: image.file.size > 0 ? image.file : undefined,
                                snapshotContext: findSnapshotContext(image, composerImages),
                              }}
                            />
                          ) : null}
                          {image ? (
                            <AttachmentUploadProgress image={image} threadId={threadId} />
                          ) : (
                            <div className="pointer-events-none absolute bottom-0 left-0 right-0 bg-background/95 p-1 text-2xs">
                              0% uploaded
                            </div>
                          )}
                          {attachments.nonPersistedComposerImageIdSet.has(id) && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    role="img"
                                    aria-label="Draft attachment may not persist"
                                    className="absolute left-1 top-1 inline-flex items-center justify-center rounded-sm bg-background/85 p-0.5 text-warning-foreground"
                                  >
                                    <CircleAlertIcon className="size-3" />
                                  </span>
                                }
                              />
                              <TooltipPopup
                                side="top"
                                className="max-w-64 whitespace-normal leading-tight"
                              >
                                Draft attachment could not be saved locally and may be lost on
                                navigation.
                              </TooltipPopup>
                            </Tooltip>
                          )}
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                            onClick={() => removeComposerImage(id)}
                            aria-label={`Remove ${name}`}
                            disabled={isPendingTurnDispatchBlocked}
                          >
                            <XIcon />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  {visibleComposerFilePaths.length > 0 && (
                    <div className="mb-3 flex flex-wrap gap-1.5">
                      {visibleComposerFilePaths.map((filePath) => {
                        const displayPath = relativePathForDisplay(
                          filePath,
                          threadWorkspaceCwd(activeThread, activeProject),
                        );
                        return (
                          <FileChip
                            key={filePath}
                            path={filePath}
                            label={basenameOfPath(displayPath)}
                            title={displayPath}
                            theme={resolvedTheme}
                            className="max-w-60"
                            onRemove={() => removeComposerFilePath(filePath)}
                            removeDisabled={isPendingTurnDispatchBlocked}
                            removeLabel={`Remove ${displayPath}`}
                          />
                        );
                      })}
                    </div>
                  )}
                  {attachmentCount > ATTACHMENT_PREVIEW_LIMIT && !attachmentsNeedAttention ? (
                    <button
                      type="button"
                      className="mb-2 rounded-sm text-xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      aria-expanded={showAllAttachments}
                      onClick={() => setShowAllAttachments((current) => !current)}
                    >
                      {showAllAttachments
                        ? "Show fewer attachments"
                        : `Show all ${attachmentCount} attachments`}
                    </button>
                  ) : null}
                </div>
              )}
              {collapsed && attachmentCount > 0 ? (
                <button
                  type="button"
                  data-composer-attachment-disclosure="true"
                  className="mb-1 flex motion-safe:animate-fade-in items-center gap-1 text-xs text-muted-foreground"
                  onClick={() => {
                    expand();
                    // This button unmounts on expand; keep keyboard focus in the composer.
                    requestAnimationFrame(() => {
                      const tray = document.getElementById(attachmentTrayId);
                      const target = tray?.querySelector<HTMLElement>(
                        "button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
                      );
                      target?.focus();
                      // A chip still fading in from `visibility: hidden` can refuse focus.
                      if (!target || document.activeElement !== target)
                        composerEditorRef.current?.focus();
                    });
                  }}
                  aria-expanded={false}
                  aria-controls={attachmentTrayId}
                >
                  <PaperclipIcon className="size-3" />
                  {attachmentCount} {attachmentCount === 1 ? "attachment" : "attachments"}
                </button>
              ) : null}
              <ComposerPromptEditor
                workspaceCwd={threadWorkspaceCwd(activeThread, activeProject)}
                richTextEnabled={settings.composerRichTextEnabled}
                ref={composerEditorRef}
                mentions={
                  isComposerApprovalState
                    ? []
                    : activePendingProgress
                      ? (activePendingProgress.activeDraft?.mentions ?? [])
                      : mentions
                }
                value={
                  isComposerApprovalState
                    ? ""
                    : activePendingProgress
                      ? activePendingProgress.customAnswer
                      : prompt
                }
                cursor={editorCursor}
                terminalContexts={
                  !isComposerApprovalState && pendingUserInputs.length === 0
                    ? composerTerminalContexts
                    : []
                }
                onRemoveTerminalContext={attachments.removeComposerTerminalContextFromDraft}
                onChange={onEditorChange}
                onCommandKeyDown={handleCommandKey}
                onPaste={attachments.onComposerPaste}
                placeholder={
                  isComposerApprovalState
                    ? (activePendingApproval?.detail ?? "Resolve this approval request to continue")
                    : activePendingProgress
                      ? activePendingProgress.activeQuestion?.allowCustomAnswer === false
                        ? "Choose one of the options above"
                        : "Type your own answer, or leave this blank to use the selected option"
                      : showPlanFollowUpPrompt && activeProposedPlan
                        ? "Add feedback to refine the plan, or leave this blank to implement it"
                        : revertInProgress
                          ? "Reverting… you can type, sending resumes when it's done"
                          : modelControls.noProviderAvailable
                            ? "Enable a provider in Settings to send a message"
                            : phase === "disconnected" && modelControls.hasThreadStarted
                              ? "Ask for follow-up changes or attach files"
                              : "Ask F5 to build, fix, or explain... (@ files, / commands)"
                }
                disabled={
                  isComposerApprovalState ||
                  isPendingTurnDispatchBlocked ||
                  activePendingProgress?.activeQuestion?.allowCustomAnswer === false
                }
                id={composerEditorId}
                ariaLabel="Message"
                suggestionListId={composerSuggestionListId}
                activeSuggestionId={
                  composerSuggestionsVisible &&
                  composerMenuItems.length > 0 &&
                  activeComposerMenuItem
                    ? composerSuggestionOptionId(
                        composerSuggestionListId,
                        activeComposerMenuItem.id,
                      )
                    : undefined
                }
              />
            </div>

            {/* Bottom toolbar */}
            <div
              data-chat-composer-footer="true"
              className={cn(
                "@container/composer-footer flex w-full shrink-0 items-center justify-between px-2 pb-2",
                isComposerFooterCompact ? "gap-1.5" : "flex-wrap gap-2 sm:flex-nowrap sm:gap-1",
              )}
            >
              <ComposerFooterControls
                threadId={threadId}
                compact={isComposerFooterCompact}
                isComposerApprovalState={isComposerApprovalState}
                model={modelControls}
                mode={modeControls}
                send={sendControls}
                onAttachFiles={(files) => {
                  // Attaching expands a scroll-collapsed composer (redesign).
                  expand();
                  attachments.onAttachFiles(files);
                }}
                onMentionFile={handleMentionFile}
                contextSummary={contextSummary}
                projectPicker={projectPicker}
              />
              <ComposerPrimaryAction
                prompt={prompt}
                send={sendControls}
                mode={modeControls}
                pending={{
                  ...pendingInteraction,
                  activePendingProgress,
                  activePendingResolvedAnswers: pendingRequest
                    ? buildPendingUserInputAnswers(pendingRequest.questions, answers)
                    : null,
                }}
                sendShortcutLabel={sendShortcutLabel}
                leading={
                  isComposerFooterCompact ? null : (
                    <>
                      {sendControls.phase !== "running" && !activePendingProgress ? (
                        <span
                          data-composer-send-hint=""
                          className="hidden text-2xs whitespace-nowrap text-faint-foreground @xl/composer-footer:inline"
                        >
                          {sendShortcutLabel} to send
                        </span>
                      ) : null}
                      <ContextMeter tokenUsage={tokenUsage} promptCache={promptCache} />
                    </>
                  )
                }
              />
            </div>
          </div>
        </form>
      </PopupFocusContext>
    </PopupOwnerAttributesContext>
  );
}
