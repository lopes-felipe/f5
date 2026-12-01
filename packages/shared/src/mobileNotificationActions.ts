import type { MobileApproval, MobilePendingInput } from "@t3tools/contracts/mobile/v1";

const MAX_PREVIEW_CHARS = 240;

export function approvalNotificationPreview(approval: typeof MobileApproval.Type | undefined) {
  if (
    !approval?.detail ||
    approval.defaultToNo ||
    !approval.decisions.includes("accept") ||
    !approval.decisions.includes("decline")
  )
    return;
  const preview = [approval.title, approval.detail, approval.description, approval.decisionReason]
    .filter(Boolean)
    .join(" · ");
  if (preview.length <= MAX_PREVIEW_CHARS) return preview;
}

export function notificationTextQuestion(input: typeof MobilePendingInput.Type | undefined) {
  const question = input?.questions[0];
  if (
    input?.responseMode === "native" &&
    !input.hostOnly &&
    input.questions.length === 1 &&
    question &&
    question.question.length > 0 &&
    question.question.length <= MAX_PREVIEW_CHARS &&
    !question.multiSelect &&
    !question.options.length &&
    question.allowCustomAnswer !== false
  )
    return question;
}
