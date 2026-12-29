/**
 * Stalled-turn detection: a turn that ended normally but announced work it never did
 * ("Running the full checks:", "Next: …"). Under a delivery policy, F5 sends "continue" instead of
 * waiting for the user to, at most twice in a row.
 */
import type { ShipPolicyMode } from "@t3tools/contracts";

export const STALLED_CONTINUE_PREFIX = "stalled-continue:";
export const STALLED_CONTINUE_MESSAGE = "continue";
export const MAX_CONSECUTIVE_STALLED_CONTINUES = 2;
/** How much of the final message the classifier sees. */
export const STALLED_TAIL_CHARS = 600;

export interface StalledTurnInput {
  readonly turnId: string;
  readonly policyMode: ShipPolicyMode;
  readonly thread: {
    readonly latestTurnId: string | null;
    readonly latestTurnState: string | null;
    readonly workflow: boolean;
    readonly interactionMode: string;
    readonly inactive: boolean;
    readonly busy: boolean;
    readonly awaitingUser: boolean;
  };
  /**
   * IDs of the thread's latest user messages, newest first, at least one more than the limit.
   * Read apart from assistant messages, which a long turn stores by the dozen.
   */
  readonly recentUserMessageIds: ReadonlyArray<string>;
  /** The text of this turn's last assistant message, or null when it wrote none. */
  readonly finalText: string | null;
  /** A plan was proposed in this turn: it waits for approval, not for "continue". */
  readonly planInTurn: boolean;
}

export type StalledTurnDecision =
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "classify"; readonly tail: string };

// Phrases that announce a next step. Only a turn ending on one is worth asking the classifier.
// "Let me know …" and "the server is running" are ordinary closing lines, not announcements.
const ANNOUNCES_MORE =
  /\b(?:next(?: up)?[:,]|now i'?ll|i'?ll now|i will now|let me (?!know\b)|running (?:the|now|all|it)\b|while (?:that|it|those) runs?|continuing|starting (?:on|with)|moving on|then i'?ll|remaining:)/i;
const ENDS_OPEN = /(?::|…|\.\.\.)\s*$/;
const PULL_REQUEST_LINK = /https?:\/\/\S+\/(?:pull|pulls|merge_requests|pullrequest)\/\d+/i;

export function stalledTurnDecision(input: StalledTurnInput): StalledTurnDecision {
  const { thread } = input;
  if (input.policyMode === "off") return { kind: "skip", reason: "policy-off" };
  if (thread.latestTurnId !== input.turnId || thread.latestTurnState !== "completed")
    return { kind: "skip", reason: "not-completed" };
  if (thread.workflow) return { kind: "skip", reason: "workflow" };
  if (thread.interactionMode === "plan") return { kind: "skip", reason: "plan-mode" };
  if (thread.inactive) return { kind: "skip", reason: "inactive" };
  if (thread.busy) return { kind: "skip", reason: "busy" };
  if (thread.awaitingUser) return { kind: "skip", reason: "awaiting-user" };
  if (input.planInTurn) return { kind: "skip", reason: "plan-proposed" };

  // Without the user messages the streak is unknown, so the cap cannot be trusted.
  if (input.recentUserMessageIds.length === 0) return { kind: "skip", reason: "no-user-message" };
  let streak = 0;
  for (const id of input.recentUserMessageIds) {
    if (!id.startsWith(STALLED_CONTINUE_PREFIX)) break;
    streak++;
  }
  if (streak >= MAX_CONSECUTIVE_STALLED_CONTINUES) return { kind: "skip", reason: "limit" };

  const text = input.finalText?.trim() ?? "";
  if (!text) return { kind: "skip", reason: "no-reply" };
  const tail = text.slice(-STALLED_TAIL_CHARS);
  if (/\?\s*$/.test(tail)) return { kind: "skip", reason: "question" };
  // A turn that hands back a PR is done with this round.
  if (PULL_REQUEST_LINK.test(tail.slice(-300))) return { kind: "skip", reason: "handed-back" };
  if (!ENDS_OPEN.test(tail) && !ANNOUNCES_MORE.test(tail.slice(-240)))
    return { kind: "skip", reason: "ends-closed" };
  return { kind: "classify", tail };
}

export function stalledTurnPrompt(tail: string): string {
  return [
    "An AI coding agent ended its turn with the message below. No one has replied yet.",
    'Answer "unfinished" only when the agent stopped mid-work: it announced a next step it did not',
    'perform (for example it ends with "Running the tests:" or "Next: …"), or listed work as remaining',
    "and gave no reason to wait.",
    'Answer "question" when it asks the user for a decision, information, approval or an action only',
    "the user can take.",
    'Answer "finished" when it reports the work done, hands results back, or explains why it stopped.',
    "",
    "<final_message>",
    // The message is the agent's own text: it must not be able to close the frame early.
    tail.replaceAll(/<\/?final_message>/giu, ""),
    "</final_message>",
  ].join("\n");
}
