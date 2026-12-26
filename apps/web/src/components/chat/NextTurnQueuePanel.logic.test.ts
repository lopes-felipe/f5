import {
  CommandId,
  QueueReasonCode,
  ThreadId,
  type NextTurnQueueItem,
  type NextTurnQueueSnapshot,
} from "@t3tools/contracts";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { describe, expect, it } from "vitest";

import {
  buildQueueRowDisplay,
  describeQueueBlockedState,
  describeQueueReason,
  isFoldedUsageLimitItem,
  mergeVisibleOrder,
  queuedTurnLabel,
  rebuildEditedText,
} from "./NextTurnQueuePanel.logic";

describe("isFoldedUsageLimitItem", () => {
  const folded = CommandId.makeUnsafe("folded");
  const item = (
    scheduleReason: NextTurnQueueItem["scheduleReason"],
    status: NextTurnQueueItem["status"],
    itemId = folded,
  ) => ({ itemId, scheduleReason, status }) as NextTurnQueueItem;

  it("folds only the pending continue the card shows", () => {
    expect(isFoldedUsageLimitItem(item("usage_limit_reset", "queued"), folded)).toBe(true);
    expect(isFoldedUsageLimitItem(item("usage_limit_reset", "dispatching"), folded)).toBe(true);
    expect(isFoldedUsageLimitItem(item("usage_limit_reset", "queued"), null)).toBe(false);
    expect(
      isFoldedUsageLimitItem(
        item("usage_limit_reset", "queued", CommandId.makeUnsafe("leftover")),
        folded,
      ),
    ).toBe(false);
  });

  it("keeps failed continues and ordinary turns visible", () => {
    expect(isFoldedUsageLimitItem(item("usage_limit_reset", "failed"), folded)).toBe(false);
    expect(isFoldedUsageLimitItem(item(undefined, "queued"), folded)).toBe(false);
  });
});

describe("mergeVisibleOrder", () => {
  const [a, b, c, hidden] = ["a", "b", "c", "hidden"].map((id) => CommandId.makeUnsafe(id)) as [
    CommandId,
    CommandId,
    CommandId,
    CommandId,
  ];
  const hiddenIds = new Set([hidden]);

  it.each([
    ["front", [hidden, a, b, c], [hidden, c, a, b]],
    ["middle", [a, hidden, b, c], [c, hidden, a, b]],
    ["end", [a, b, c, hidden], [c, a, b, hidden]],
  ] as const)("keeps a hidden item at the %s", (_position, fullOrder, expected) => {
    expect(mergeVisibleOrder(fullOrder, hiddenIds, [c, a, b])).toEqual(expected);
  });
});

describe("describeQueueBlockedState", () => {
  it.each(QueueReasonCode.literals)("has specific copy for %s without a detail", (reasonCode) => {
    const copy = describeQueueReason(reasonCode);
    expect(copy).toBeTruthy();
    expect(copy).not.toContain("needs attention");
  });
  it.each([
    ["usage_limit_reset", "Waiting for the usage limit to reset."],
    ["usage_limit_context_changed", "Provider changed since the limit; review before continuing."],
  ] as const)("describes %s", (reasonCode, message) => {
    expect(describeQueueReason(reasonCode)).toBe(message);
  });

  it("directs previously paused queues to Resume without promising delivery recovery", () => {
    const snapshot: NextTurnQueueSnapshot = {
      threadId: ThreadId.makeUnsafe("previously-paused"),
      items: [],
      revision: 1,
      paused: true,
      holds: [
        {
          kind: "turn",
          reasonCode: "turn_never_started",
          detail: null,
          actor: "test",
          since: "2026-01-01T00:00:00.000Z",
          actions: ["resume"],
        },
      ],
      wait: null,
      maxItems: 10,
      quarantinedCount: 0,
    };
    expect(describeQueueBlockedState(snapshot)).toBe(
      "Resume to recheck the previous message. If the queue pauses again, its delivery is still unconfirmed.",
    );
  });

  it("leaves a workspace pause to the workspace status card", () => {
    const snapshot: NextTurnQueueSnapshot = {
      threadId: ThreadId.makeUnsafe("drifted"),
      items: [],
      revision: 1,
      paused: true,
      holds: [
        {
          kind: "workspace",
          reasonCode: "worktree_missing",
          detail: "The recorded worktree does not match this repository and branch.",
          actor: "test",
          since: "2026-01-01T00:00:00.000Z",
          actions: ["workspace"],
        },
      ],
      wait: null,
      maxItems: 10,
      quarantinedCount: 0,
    };
    // The card says what the workspace needs, so the queue says nothing about it.
    expect(describeQueueBlockedState(snapshot, { workspaceCardShown: true })).toBeNull();
    expect(
      describeQueueBlockedState(
        {
          ...snapshot,
          holds: [],
          wait: { reasonCode: "workspace_switch", detail: null, retryAt: null },
        },
        { workspaceCardShown: true },
      ),
    ).toBeNull();
    // Without the card (an older server, or a snapshot still loading) keep the server's detail.
    expect(describeQueueBlockedState(snapshot)).toBe(snapshot.holds[0]?.detail);
    // A pause that is not about the workspace is still explained beside the card.
    expect(
      describeQueueBlockedState(
        {
          ...snapshot,
          holds: [
            {
              kind: "user",
              reasonCode: "manual_pause",
              detail: null,
              actor: "user",
              since: "2026-01-01T00:00:00.000Z",
              actions: ["resume"],
            },
          ],
        },
        { workspaceCardShown: true },
      ),
    ).toBe("Queue paused — new turns will wait here.");
  });
});

describe("buildQueueRowDisplay", () => {
  const item = (commandId: string, text: string, messageId = `message:${commandId}`) =>
    ({
      command: {
        commandId: CommandId.makeUnsafe(commandId),
        message: { messageId, text, attachments: [] },
      },
    }) as unknown as NextTurnQueueItem;

  it("renders message-mode answers instead of their JSON payload", () => {
    expect(
      buildQueueRowDisplay(
        item("answer-delivery:1", JSON.stringify({ 0: { answers: ["Connected successfully"] } })),
      ).label,
    ).toBe("Answer · Connected successfully");
  });

  it("still recognizes an answer after an edit or retry renamed its command", () => {
    expect(
      buildQueueRowDisplay(
        item(
          "edited-command",
          JSON.stringify({ 0: { answers: ["A", "B"] }, 1: { answers: ["C"] } }),
          "answer:respond#retry",
        ),
      ).label,
    ).toBe("Answer · A · B · C");
  });

  it("keeps the raw text for malformed answers and ordinary turns", () => {
    expect(buildQueueRowDisplay(item("answer-delivery:2", "not json")).label).toBe("not json");
    const ordinary = JSON.stringify({ 0: { answers: ["x"] } });
    expect(buildQueueRowDisplay(item("plain", ordinary)).label).toBe(ordinary);
  });

  it("labels a pending send the same way from its composer counts", () => {
    const empty = { visibleText: "", attachedFilePaths: [] };
    expect(queuedTurnLabel(empty, { imageCount: 2, fileCount: 0 })).toBe("Image-only turn");
    expect(queuedTurnLabel(empty, { imageCount: 1, fileCount: 1 })).toBe("Attachment-only turn");
    expect(queuedTurnLabel({ ...empty, visibleText: "Fix" }, { imageCount: 1, fileCount: 0 })).toBe(
      "Fix",
    );
  });

  it("labels an image-only turn instead of showing its hidden prompt", () => {
    const display = buildQueueRowDisplay(imageOnlyItem());
    expect(display.label).toBe("Image-only turn");
    expect(display.visibleText).toBe("");
    expect(display.copyText).toBe("");
  });
});

const attachment = {
  image: { type: "image", id: "image-1", name: "shot.png" },
  file: { type: "file", id: "file-1", name: "spec.pdf" },
};
const imageOnlyItem = (
  text = IMAGE_ONLY_BOOTSTRAP_PROMPT,
  attachments: ReadonlyArray<object> = [attachment.image],
) =>
  ({
    command: {
      commandId: CommandId.makeUnsafe("image-only"),
      message: { messageId: "image-only-message", text, attachments },
    },
  }) as unknown as NextTurnQueueItem;

describe("rebuildEditedText", () => {
  it("keeps the hidden prompt when an attachment-only turn is saved without words", () => {
    expect(rebuildEditedText(imageOnlyItem(), "")).toBe(IMAGE_ONLY_BOOTSTRAP_PROMPT);
    expect(rebuildEditedText(imageOnlyItem(), "  ")).toBe(IMAGE_ONLY_BOOTSTRAP_PROMPT);
    const fileOnly = imageOnlyItem(IMAGE_ONLY_BOOTSTRAP_PROMPT, [attachment.file]);
    expect(rebuildEditedText(fileOnly, "")).toBe(IMAGE_ONLY_BOOTSTRAP_PROMPT);
  });

  it("restores the hidden prompt when the words of a turn with images are cleared", () => {
    expect(rebuildEditedText(imageOnlyItem("Fix this"), "")).toBe(IMAGE_ONLY_BOOTSTRAP_PROMPT);
  });

  it("leaves nothing to send when a turn without attachments loses its words", () => {
    expect(rebuildEditedText(imageOnlyItem("Fix this", []), " ")).toBe("");
  });

  it("replaces the hidden prompt with words added while editing", () => {
    expect(rebuildEditedText(imageOnlyItem(), " What is this? ")).toBe("What is this?");
  });

  it("keeps send-time context after edited words", () => {
    const text = "Fix it\n\n<attached_files>\n- /repo/a.ts\n</attached_files>";
    expect(rebuildEditedText(imageOnlyItem(text), "Fix this")).toBe(
      "Fix this\n\n<attached_files>\n- /repo/a.ts\n</attached_files>",
    );
  });
});
