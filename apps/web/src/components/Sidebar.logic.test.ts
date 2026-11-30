import {
  type CodeReviewWorkflowSummary as CodeReviewWorkflow,
  type InvestigationWorkflowSummary as InvestigationWorkflow,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { createPlanningWorkflow } from "../test/workflowFixtures";
import { describe, expect, it } from "vitest";

import {
  buildRenderedProjectThreadIds,
  findShelfBucketForThread,
  formatCompactCount,
  getVisibleSidebarThreadIds,
  isTrailingDoubleClick,
  partitionAgedSidebarItems,
  polledSidebarGitStatusCwds,
  sharedFolderWorkflowThreadIds,
  sidebarPullRequestLinkTargets,
  reconcileFrozenOrder,
  resolveSidebarComposerDraftPreview,
  resolvePrimaryNewThreadProjectId,
  resolveSidebarNewThreadEnvMode,
  resolveSidebarNewThreadIntent,
  resolveThreadRowClassName,
  resolveWorkflowThreadListExpanded,
  resolveThreadStatusPill,
  shouldStartThreadRowRenameOnDoubleClick,
  shouldClearThreadSelectionOnMouseDown,
  toggleWorkflowThreadListExpansion,
  threadBucketExpansionKey,
} from "./Sidebar.logic";

describe("formatCompactCount", () => {
  it("keeps counts under 1000 exact and shortens thousands", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(432)).toBe("432");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(1000)).toBe("1k");
    expect(formatCompactCount(2224)).toBe("2.2k");
    expect(formatCompactCount(9_999)).toBe("9.9k");
    expect(formatCompactCount(15_400)).toBe("15k");
  });
});

describe("partitionAgedSidebarItems", () => {
  const now = Date.parse("2026-11-03T12:00:00.000Z");
  const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const items = [
    { id: "fresh", at: daysAgo(1) },
    { id: "stale", at: daysAgo(8) },
    { id: "boundary", at: daysAgo(7) },
    { id: "exempt", at: daysAgo(30) },
    { id: "unknown", at: null },
  ];
  const accessors = {
    getKey: (item: (typeof items)[number]) => item.id,
    getActivityAt: (item: (typeof items)[number]) => item.at,
  };

  it("folds items idle longer than the threshold, keeping order on both sides", () => {
    const result = partitionAgedSidebarItems(items, now, 7, new Set(["exempt"]), accessors);
    expect(result.recent.map((item) => item.id)).toEqual([
      "fresh",
      "boundary",
      "exempt",
      "unknown",
    ]);
    expect(result.older.map((item) => item.id)).toEqual(["stale"]);
  });

  it("keeps everything recent when aging is off", () => {
    const result = partitionAgedSidebarItems(items, now, 0, new Set(), accessors);
    expect(result.recent).toHaveLength(items.length);
    expect(result.older).toEqual([]);
  });

  it("honours every exemption regardless of age", () => {
    const result = partitionAgedSidebarItems(
      items,
      now,
      3,
      new Set(["stale", "boundary", "exempt"]),
      accessors,
    );
    expect(result.older).toEqual([]);
  });
});

describe("findShelfBucketForThread", () => {
  const thread = (id: string) => ({ id: ThreadId.makeUnsafe(id) });
  const lists = {
    scheduledThreads: [thread("scheduled")],
    snoozedThreads: [thread("snoozed")],
    settledThreads: [thread("settled")],
    archivedSidebarItems: [
      { kind: "workflow" as const },
      { kind: "thread" as const, thread: thread("archived") },
    ],
  };

  it("finds the bucket that lists the open thread", () => {
    expect(findShelfBucketForThread(lists, ThreadId.makeUnsafe("scheduled"))).toBe("scheduled");
    expect(findShelfBucketForThread(lists, ThreadId.makeUnsafe("snoozed"))).toBe("snoozed");
    expect(findShelfBucketForThread(lists, ThreadId.makeUnsafe("settled"))).toBe("settled");
    expect(findShelfBucketForThread(lists, ThreadId.makeUnsafe("archived"))).toBe("archived");
  });

  it("returns null for threads off the shelf and for no thread", () => {
    expect(findShelfBucketForThread(lists, ThreadId.makeUnsafe("active"))).toBeNull();
    expect(findShelfBucketForThread(lists, null)).toBeNull();
  });
});

describe("polledSidebarGitStatusCwds", () => {
  const target = (
    id: string,
    cwd: string | null,
    archived: boolean,
    branch: string | null = "f5/x",
  ) => ({
    threadId: ThreadId.makeUnsafe(id),
    branch,
    archived,
    cwd,
  });

  it("polls live branch threads and the open thread, never other archived ones", () => {
    const targets = [
      target("live", "/repo/live", false),
      target("archived", "/repo/archived", true),
      target("open-archived", "/repo/open", true),
      target("no-branch", "/repo/no-branch", false, null),
      target("no-cwd", null, false),
    ];

    expect([...polledSidebarGitStatusCwds(targets, ThreadId.makeUnsafe("open-archived"))]).toEqual([
      "/repo/live",
      "/repo/open",
    ]);
    expect([...polledSidebarGitStatusCwds(targets, null)]).toEqual(["/repo/live"]);
  });

  it("keeps polling a workspace shared by a live and an archived thread", () => {
    const targets = [
      target("archived", "/repo/shared", true),
      target("live", "/repo/shared", false),
    ];

    expect([...polledSidebarGitStatusCwds(targets, null)]).toEqual(["/repo/shared"]);
    expect([
      ...polledSidebarGitStatusCwds(targets, ThreadId.makeUnsafe("live"), "/repo/shared"),
    ]).toEqual([]);
  });
});

describe("resolveSidebarComposerDraftPreview", () => {
  const emptyDraft = {
    prompt: "",
    images: [],
    filePaths: [],
    terminalContexts: [],
  };

  it("returns a compact preview for unsent text", () => {
    expect(
      resolveSidebarComposerDraftPreview({
        ...emptyDraft,
        prompt: "  Draft   details for the sidebar  ",
      }),
    ).toBe("Draft details for the sidebar");
  });

  it("describes non-text sendable content and ignores empty drafts", () => {
    expect(
      resolveSidebarComposerDraftPreview({
        ...emptyDraft,
        images: [{} as never],
        filePaths: ["src/index.ts"],
      }),
    ).toBe("1 image · 1 file");
    expect(resolveSidebarComposerDraftPreview(emptyDraft)).toBeNull();
  });
});

function makeLatestTurn() {
  return {
    turnId: "turn-1" as never,
    state: "completed" as const,
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt: "2026-03-09T10:00:00.000Z",
    completedAt: "2026-03-09T10:05:00.000Z",
  };
}

function itemIds(ids: readonly string[]) {
  return ids.map((id) => ({ id }));
}

describe("shouldClearThreadSelectionOnMouseDown", () => {
  it("preserves selection for thread items", () => {
    const child = {
      closest: (selector: string) =>
        selector.includes("[data-thread-item]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(child)).toBe(false);
  });

  it("preserves selection for thread list toggle controls", () => {
    const selectionSafe = {
      closest: (selector: string) =>
        selector.includes("[data-thread-selection-safe]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(selectionSafe)).toBe(false);
  });

  it("clears selection for unrelated sidebar clicks", () => {
    const unrelated = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(unrelated)).toBe(true);
  });
});

describe("isTrailingDoubleClick", () => {
  it("treats a single click as a normal activation", () => {
    expect(isTrailingDoubleClick(1)).toBe(false);
  });

  it("treats synthetic or keyboard activation as normal activation", () => {
    expect(isTrailingDoubleClick(0)).toBe(false);
  });

  it("suppresses the trailing click dispatched by double-click", () => {
    expect(isTrailingDoubleClick(2)).toBe(true);
  });
});

describe("shouldStartThreadRowRenameOnDoubleClick", () => {
  it("allows plain row-body double-clicks", () => {
    const target = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(
      shouldStartThreadRowRenameOnDoubleClick({
        isDraft: false,
        isRenaming: false,
        hasModifierKey: false,
        target,
      }),
    ).toBe(true);
  });

  it("suppresses draft, existing rename, and modifier double-clicks", () => {
    const target = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(
      shouldStartThreadRowRenameOnDoubleClick({
        isDraft: true,
        isRenaming: false,
        hasModifierKey: false,
        target,
      }),
    ).toBe(false);
    expect(
      shouldStartThreadRowRenameOnDoubleClick({
        isDraft: false,
        isRenaming: true,
        hasModifierKey: false,
        target,
      }),
    ).toBe(false);
    expect(
      shouldStartThreadRowRenameOnDoubleClick({
        isDraft: false,
        isRenaming: false,
        hasModifierKey: true,
        target,
      }),
    ).toBe(false);
  });

  it("suppresses double-clicks from trailing row controls", () => {
    const target = {
      closest: (selector: string) => (selector.includes("button") ? ({} as Element) : null),
    } as unknown as HTMLElement;

    expect(
      shouldStartThreadRowRenameOnDoubleClick({
        isDraft: false,
        isRenaming: false,
        hasModifierKey: false,
        target,
      }),
    ).toBe(false);
  });
});

describe("resolveSidebarNewThreadEnvMode", () => {
  it("uses the app default when the caller does not request a specific mode", () => {
    expect(
      resolveSidebarNewThreadEnvMode({
        defaultEnvMode: "worktree",
      }),
    ).toBe("worktree");
  });

  it("preserves an explicit requested mode over the app default", () => {
    expect(
      resolveSidebarNewThreadEnvMode({
        requestedEnvMode: "local",
        defaultEnvMode: "worktree",
      }),
    ).toBe("local");
  });
});

describe("resolvePrimaryNewThreadProjectId", () => {
  const active = ProjectId.makeUnsafe("project-active");
  const draft = ProjectId.makeUnsafe("project-draft");
  const recent = ProjectId.makeUnsafe("project-recent");
  const first = ProjectId.makeUnsafe("project-first");

  it("prefers the open thread's project, then the open draft's", () => {
    expect(
      resolvePrimaryNewThreadProjectId({
        activeThreadProjectId: active,
        activeDraftProjectId: draft,
        mostRecentProjectId: recent,
        firstProjectId: first,
      }),
    ).toBe(active);
    expect(
      resolvePrimaryNewThreadProjectId({
        activeThreadProjectId: undefined,
        activeDraftProjectId: draft,
        mostRecentProjectId: recent,
        firstProjectId: first,
      }),
    ).toBe(draft);
  });

  it("falls back to the most recent project, then the first project", () => {
    expect(
      resolvePrimaryNewThreadProjectId({
        activeThreadProjectId: null,
        activeDraftProjectId: null,
        mostRecentProjectId: recent,
        firstProjectId: first,
      }),
    ).toBe(recent);
    expect(
      resolvePrimaryNewThreadProjectId({
        activeThreadProjectId: undefined,
        activeDraftProjectId: undefined,
        mostRecentProjectId: null,
        firstProjectId: first,
      }),
    ).toBe(first);
  });

  it("returns null without projects", () => {
    expect(
      resolvePrimaryNewThreadProjectId({
        activeThreadProjectId: undefined,
        activeDraftProjectId: undefined,
        mostRecentProjectId: null,
        firstProjectId: null,
      }),
    ).toBeNull();
  });

  it("ignores stale bootstrap/draft context when its project no longer exists", () => {
    const context = {
      activeThreadProjectId: active,
      activeDraftProjectId: draft,
      mostRecentProjectId: recent,
      firstProjectId: first,
    };
    expect(resolvePrimaryNewThreadProjectId({ ...context, projects: [] })).toBeNull();
    expect(resolvePrimaryNewThreadProjectId({ ...context, projects: [{ id: recent }] })).toBe(
      recent,
    );
  });
});

describe("resolveSidebarNewThreadIntent", () => {
  it("uses the default mode for an unmodified click", () => {
    expect(
      resolveSidebarNewThreadIntent({
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
      }),
    ).toEqual({ forceNonDefaultEnvMode: false, openInNewWindow: false });
  });

  it("forces the non-default mode for shift-click", () => {
    expect(
      resolveSidebarNewThreadIntent({
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
      }),
    ).toEqual({ forceNonDefaultEnvMode: true, openInNewWindow: false });
  });

  it("opens the alternate-mode thread in a new window for mod-shift-click", () => {
    expect(
      resolveSidebarNewThreadIntent({
        shiftKey: true,
        metaKey: true,
        ctrlKey: false,
      }),
    ).toEqual({ forceNonDefaultEnvMode: true, openInNewWindow: true });
  });
});

describe("workflow thread list helpers", () => {
  it("collapses workflow threads by default when the setting is off", () => {
    expect(
      resolveWorkflowThreadListExpanded({
        expandByDefault: false,
        activeThreadId: null,
        workflowThreadIds: [ThreadId.makeUnsafe("thread-a")],
      }),
    ).toBe(false);
  });

  it("reveals the active workflow thread when there is no explicit override", () => {
    expect(
      resolveWorkflowThreadListExpanded({
        expandByDefault: false,
        activeThreadId: ThreadId.makeUnsafe("thread-a"),
        workflowThreadIds: [ThreadId.makeUnsafe("thread-a")],
      }),
    ).toBe(true);
  });

  it("collapses completed workflows even when expanding by default", () => {
    const input = {
      expandByDefault: true,
      activeThreadId: null,
      workflowThreadIds: [ThreadId.makeUnsafe("thread-a")],
    };
    expect(resolveWorkflowThreadListExpanded({ ...input, overallState: "completed" })).toBe(false);
    expect(resolveWorkflowThreadListExpanded({ ...input, overallState: "active" })).toBe(true);
    // The open thread still reveals its finished workflow, and a user toggle still wins.
    expect(
      resolveWorkflowThreadListExpanded({
        ...input,
        activeThreadId: ThreadId.makeUnsafe("thread-a"),
        overallState: "completed",
      }),
    ).toBe(true);
    expect(
      resolveWorkflowThreadListExpanded({
        ...input,
        overrideExpanded: true,
        overallState: "completed",
      }),
    ).toBe(true);
  });

  it("prefers the explicit override over the default and active-thread fallback", () => {
    expect(
      resolveWorkflowThreadListExpanded({
        overrideExpanded: false,
        expandByDefault: true,
        activeThreadId: ThreadId.makeUnsafe("thread-a"),
        workflowThreadIds: [ThreadId.makeUnsafe("thread-a")],
      }),
    ).toBe(false);
  });

  it("drops redundant overrides when toggling back to the default state", () => {
    expect(
      toggleWorkflowThreadListExpansion({
        workflowId: "workflow-1",
        workflowExpandedById: {
          "workflow-1": true,
        },
        fallbackExpanded: false,
      }),
    ).toEqual({});
  });

  it("stores a workflow-specific override when toggling away from the default state", () => {
    expect(
      toggleWorkflowThreadListExpansion({
        workflowId: "workflow-1",
        workflowExpandedById: {},
        fallbackExpanded: false,
      }),
    ).toEqual({
      "workflow-1": true,
    });
  });
});

describe("sidebar thread bucket helpers", () => {
  it("builds stable expansion keys per project bucket", () => {
    expect(threadBucketExpansionKey(ProjectId.makeUnsafe("project-1"), "active")).toBe(
      "project-1:active",
    );
    expect(threadBucketExpansionKey(ProjectId.makeUnsafe("project-1"), "archived")).toBe(
      "project-1:archived",
    );
  });

  it("applies the preview limit independently per bucket", () => {
    const activeThreadIds = [
      ThreadId.makeUnsafe("thread-a"),
      ThreadId.makeUnsafe("thread-b"),
      ThreadId.makeUnsafe("thread-c"),
    ] as const;
    const archivedThreadIds = [
      ThreadId.makeUnsafe("thread-d"),
      ThreadId.makeUnsafe("thread-e"),
      ThreadId.makeUnsafe("thread-f"),
    ] as const;

    expect(
      getVisibleSidebarThreadIds(activeThreadIds, false, 2).map((threadId) => threadId),
    ).toEqual([ThreadId.makeUnsafe("thread-a"), ThreadId.makeUnsafe("thread-b")]);

    expect(
      buildRenderedProjectThreadIds({
        activeThreadIds,
        archivedThreadIds,
        activeExpanded: false,
        archivedExpanded: true,
        previewLimit: 2,
      }),
    ).toEqual([
      ThreadId.makeUnsafe("thread-a"),
      ThreadId.makeUnsafe("thread-b"),
      ThreadId.makeUnsafe("thread-d"),
      ThreadId.makeUnsafe("thread-e"),
      ThreadId.makeUnsafe("thread-f"),
    ]);
  });
});

describe("reconcileFrozenOrder", () => {
  it("preserves the frozen order for existing items", () => {
    expect(
      reconcileFrozenOrder({
        items: itemIds(["thread-a", "thread-b", "thread-c"]),
        getKey: (item) => item.id,
        frozenOrder: ["thread-b", "thread-a", "thread-c"],
      }).map((item) => item.id),
    ).toEqual(["thread-b", "thread-a", "thread-c"]);
  });

  it("drops items that disappeared since the frozen snapshot", () => {
    expect(
      reconcileFrozenOrder({
        items: itemIds(["thread-b", "thread-c"]),
        getKey: (item) => item.id,
        frozenOrder: ["thread-a", "thread-b", "thread-c"],
      }).map((item) => item.id),
    ).toEqual(["thread-b", "thread-c"]);
  });

  it("prepends an unseen pinned draft and appends other unseen live items", () => {
    expect(
      reconcileFrozenOrder({
        items: itemIds(["draft-1", "thread-b", "thread-a", "thread-c"]),
        getKey: (item) => item.id,
        frozenOrder: ["thread-b", "thread-a"],
        prependUnseenKeys: ["draft-1"],
      }).map((item) => item.id),
    ).toEqual(["draft-1", "thread-b", "thread-a", "thread-c"]);
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    interactionMode: "plan" as const,
    latestTurn: null,
    lastVisitedAt: undefined,
    proposedPlans: [],
    tasks: [],
    session: {
      provider: "codex" as const,
      status: "running" as const,
      createdAt: "2026-03-09T10:00:00.000Z",
      updatedAt: "2026-03-09T10:00:00.000Z",
      orchestrationStatus: "running" as const,
    },
  };

  it("shows pending approval before all other statuses", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
      }),
    ).toMatchObject({ label: "Pending Approval", pulse: false });
  });

  it("shows awaiting input when plan mode is blocked on user answers", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
        hasPendingApprovals: false,
        hasPendingUserInput: true,
      }),
    ).toMatchObject({ label: "Awaiting Input", pulse: false });
  });

  it("falls back to working when the thread is actively running without blockers", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          proposedPlans: [
            {
              id: "plan-1" as never,
              turnId: "turn-1" as never,
              createdAt: "2026-03-09T10:00:00.000Z",
              updatedAt: "2026-03-09T10:05:00.000Z",
              planMarkdown: "# Plan",
              implementedAt: null,
              implementationThreadId: null,
            },
          ],
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("does not show plan ready after the proposed plan was implemented elsewhere", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          proposedPlans: [
            {
              id: "plan-1" as never,
              turnId: "turn-1" as never,
              createdAt: "2026-03-09T10:00:00.000Z",
              updatedAt: "2026-03-09T10:05:00.000Z",
              planMarkdown: "# Plan",
              implementedAt: "2026-03-09T10:06:00.000Z",
              implementationThreadId: "thread-implement" as never,
            },
          ],
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: makeLatestTurn(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });
});

describe("resolveThreadRowClassName", () => {
  it("uses the stronger selected tint and the active bar when selected and active", () => {
    const className = resolveThreadRowClassName({ isActive: true, isSelected: true });
    expect(className).toContain("bg-primary/15");
    expect(className).toContain("hover:bg-primary/20");
    expect(className).toContain("before:bg-primary");
    expect(className).not.toContain(" bg-accent ");
  });

  it("uses selected hover colors for selected threads", () => {
    const className = resolveThreadRowClassName({ isActive: false, isSelected: true });
    expect(className).toContain("bg-primary/10");
    expect(className).toContain("hover:bg-primary/15");
    expect(className).not.toContain("hover:bg-accent");
    expect(className).not.toContain("before:bg-primary");
  });

  it("marks the active row with the sidebar accent fill and primary bar", () => {
    const className = resolveThreadRowClassName({ isActive: true, isSelected: false });
    expect(className.split(" ")).toContain("bg-sidebar-accent");
    expect(className).toContain("before:bg-primary");
    expect(className).toContain("font-medium");
  });

  it("weights unread rows without the active treatment", () => {
    const unread = resolveThreadRowClassName({
      isActive: false,
      isSelected: false,
      isUnread: true,
    });
    expect(unread).toContain("font-medium text-foreground");
    expect(unread).not.toContain("before:bg-primary");
    const read = resolveThreadRowClassName({ isActive: false, isSelected: false });
    expect(read).toContain("text-muted-foreground");
    expect(read).not.toContain("font-medium");
  });
});

describe("sidebarPullRequestLinkTargets", () => {
  const thread = (id: string, archived: boolean, lookupCwd: string | null = "/repo") => ({
    id: ThreadId.makeUnsafe(id),
    archived,
    lookupCwd,
    pullRequests: [{ url: `https://github.com/o/r/pull/${id.length}` }],
  });

  it("resolves links of live threads and the open thread only", () => {
    const targets = sidebarPullRequestLinkTargets(
      [thread("live", false), thread("archived", true), thread("opened", true)],
      ThreadId.makeUnsafe("opened"),
    );
    expect(targets.map((target) => target.enabled)).toEqual([true, false, true]);
  });

  it("never resolves a thread without a repository to read from", () => {
    expect(sidebarPullRequestLinkTargets([thread("scratch", false, null)], null)).toEqual([
      { cwd: null, url: "https://github.com/o/r/pull/7", enabled: false },
    ]);
  });
});

describe("sharedFolderWorkflowThreadIds", () => {
  const id = (value: string) => ThreadId.makeUnsafe(value);
  const slot = { provider: "codex", model: "gpt-5-codex" } as const;
  const stage = (threadId: string) => ({
    slot,
    threadId: id(threadId),
    status: "completed" as const,
    pinnedTurnId: null,
    pinnedAssistantMessageId: null,
    error: null,
    updatedAt: "2026-03-11T12:00:00.000Z",
  });

  it("covers review and investigation threads, and a feature's threads before implementation", () => {
    const planning = createPlanningWorkflow({
      branchAThreadId: id("author-a"),
      branchBThreadId: id("author-b"),
      merge: { status: "merged", threadId: id("plan-merge") },
      implementation: {
        implementationSlot: slot,
        threadId: id("implementation"),
        implementationTurnId: null,
        revisionTurnId: null,
        codeReviewEnabled: true,
        codeReviews: [
          {
            reviewerLabel: "Reviewer",
            reviewerSlot: slot,
            threadId: id("implementation-review"),
            status: "completed",
            error: null,
            retryCount: 0,
            lastRetryAt: null,
            updatedAt: "2026-03-11T12:00:00.000Z",
          },
        ],
        status: "completed",
        error: null,
        retryCount: 0,
        lastRetryAt: null,
        updatedAt: "2026-03-11T12:00:00.000Z",
      },
    });
    const review = {
      reviewerA: { label: "Reviewer A", ...stage("reviewer-a") },
      reviewerB: { label: "Reviewer B", ...stage("reviewer-b") },
      consolidation: stage("review-merge"),
    } as unknown as CodeReviewWorkflow;
    const investigator = (threadId: string) => ({
      investigationThreadId: id(threadId),
      selfReviewThreadId: null,
      crossReviewThreadId: null,
    });
    const investigation = {
      investigatorA: investigator("investigator-a"),
      investigatorB: investigator("investigator-b"),
      synthesis: { threadId: id("synthesis") },
    } as unknown as InvestigationWorkflow;

    const ids = sharedFolderWorkflowThreadIds({
      planningWorkflows: [planning],
      codeReviewWorkflows: [review],
      investigationWorkflows: [investigation],
    });

    expect([...ids].toSorted()).toEqual(
      [
        "author-a",
        "author-b",
        "investigator-a",
        "investigator-b",
        "plan-merge",
        "review-merge",
        "reviewer-a",
        "reviewer-b",
        "synthesis",
      ].toSorted(),
    );
    expect(ids.has(id("implementation"))).toBe(false);
    expect(ids.has(id("implementation-review"))).toBe(false);
  });
});
