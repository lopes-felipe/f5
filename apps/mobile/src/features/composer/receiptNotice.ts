import type { Receipt } from "../../core/send";

/** What the phone says after the host answers a send. */
export function receiptNotice(receipt: Receipt): {
  text: string;
  tone: "success" | "warning" | "neutral";
} {
  switch (receipt.disposition) {
    case "unknown":
      return { text: "Send outcome unknown.", tone: "warning" };
    case "queued":
      return { text: "Queued for the next turn.", tone: "success" };
    case "paused":
      switch (receipt.holdReasons?.[0]) {
        case "worktree_missing":
        case "worktree_setup_failed":
          return {
            text: "Queued. Open the conversation on the host to fix its workspace.",
            tone: "warning",
          };
        case "delivery_ambiguous":
        case "delivery_rejected":
          return {
            text: "Queued. An earlier delivery needs attention on the host.",
            tone: "warning",
          };
        case "turn_failed":
          return {
            text: "Queued. The previous turn failed, and the queue is paused.",
            tone: "warning",
          };
        default:
          return { text: "Queued. The host's queue is paused.", tone: "warning" };
      }
    case "started":
      return { text: "Sent.", tone: "success" };
    case "steered":
      return { text: "Sent to the running turn.", tone: "success" };
    case "rejected":
      switch (receipt.reason) {
        case "stale-defaults":
          return {
            text: "The conversation settings changed. Review and send again.",
            tone: "warning",
          };
        case "stale-turn":
          return {
            text: "The turn changed or can no longer be steered. Your draft was kept.",
            tone: "warning",
          };
        case "queue-full":
          return { text: "The host queue is full. Your draft was kept.", tone: "warning" };
        case "queue-paused":
          return { text: "The host queue is paused. Your draft was kept.", tone: "warning" };
        case "image-unavailable":
          return {
            text: "A photo expired or is unavailable. Remove it and attach it again.",
            tone: "warning",
          };
        case "image-limit":
          return {
            text: "The photos exceed this conversation's attachment limits.",
            tone: "warning",
          };
        case "desktop-composer":
          return { text: "Use the desktop composer for commands and skills.", tone: "warning" };
        case "workspace-unavailable":
          return {
            text: "Open this conversation on the host to resolve the workspace issue.",
            tone: "warning",
          };
        default:
          return { text: "The host rejected this reply. Your draft was kept.", tone: "warning" };
      }
  }
}
