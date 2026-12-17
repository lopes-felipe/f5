import type {
  MobileMessage,
  MobileThreadTail,
  MobileTurnSummary,
} from "@t3tools/contracts/mobile/v1";
import type { MobileHtmlRender } from "../../core/htmlRender";

type Message = typeof MobileMessage.Type;
export type Activity = (typeof MobileThreadTail.Type)["activity"][number];
type Turn = typeof MobileTurnSummary.Type;

export type TimelineItem =
  | { readonly kind: "message"; readonly key: string; readonly message: Message }
  | {
      readonly kind: "work";
      readonly key: string;
      readonly entries: readonly Activity[];
      /** The newest group while the thread runs: still collecting tools. */
      readonly live: boolean;
    }
  | { readonly kind: "page"; readonly key: string; readonly page: MobileHtmlRender }
  | { readonly kind: "turn"; readonly key: string; readonly turn: Turn }
  | { readonly kind: "plan"; readonly key: string; readonly plan: string };

type Event =
  | { kind: "message"; at: string; order: 0; message: Message }
  | { kind: "activity"; at: string; order: 1; activity: Activity }
  | { kind: "page"; at: string; order: 1; page: MobileHtmlRender }
  | { kind: "turn"; at: string; order: 2; turn: Turn };

/** Tool rows reported as started and completed collapse to their latest state. */
export function dedupeActivity(entries: readonly Activity[]) {
  const latest = new Map<string, Activity>();
  const order: string[] = [];
  for (const entry of entries) {
    const key = entry.executionId ?? entry.id;
    if (!latest.has(key)) order.push(key);
    latest.set(key, entry);
  }
  return order.map((key) => latest.get(key)!);
}

/**
 * Messages, tool work, pages and turn summaries in the order they happened, with the proposed
 * plan last. Consecutive tool activity forms one work group. While older messages are unloaded,
 * entries from before the first loaded message wait for them instead of floating above it.
 * Ties keep messages first.
 */
export function buildTimeline(input: {
  messages: readonly Message[];
  activity: readonly Activity[];
  turns?: readonly Turn[] | undefined;
  plan?: string | null | undefined;
  hasOlderMessages: boolean;
  running: boolean;
}): TimelineItem[] {
  const oldest = input.messages[0]?.createdAt;
  const visible = (at: string) => !(input.hasOlderMessages && oldest !== undefined && at < oldest);
  const events: Event[] = input.messages.map((message) => ({
    kind: "message",
    at: message.createdAt,
    order: 0,
    message,
  }));
  for (const entry of dedupeActivity(input.activity)) {
    if (!visible(entry.createdAt)) continue;
    if (entry.htmlRender)
      events.push({
        kind: "page",
        at: entry.createdAt,
        order: 1,
        page: { ...entry.htmlRender, id: entry.id, createdAt: entry.createdAt },
      });
    else events.push({ kind: "activity", at: entry.createdAt, order: 1, activity: entry });
  }
  for (const turn of input.turns ?? []) {
    if (!turn.completedAt || !turn.diffStats || turn.diffStats.files === 0) continue;
    if (!visible(turn.completedAt)) continue;
    events.push({ kind: "turn", at: turn.completedAt, order: 2, turn });
  }
  // A stable sort keeps the input order within equal timestamps and kinds.
  events.sort((a, b) => (a.at === b.at ? a.order - b.order : a.at < b.at ? -1 : 1));

  const items: TimelineItem[] = [];
  let work: Activity[] | null = null;
  const flush = () => {
    if (!work?.length) return;
    items.push({ kind: "work", key: "work:" + work[0]!.id, entries: work, live: false });
    work = null;
  };
  for (const event of events) {
    if (event.kind === "activity") {
      (work ??= []).push(event.activity);
      continue;
    }
    flush();
    if (event.kind === "message")
      items.push({
        kind: "message",
        key: "message:" + event.message.messageId,
        message: event.message,
      });
    else if (event.kind === "page")
      items.push({ kind: "page", key: "page:" + event.page.id, page: event.page });
    else items.push({ kind: "turn", key: "turn:" + event.turn.turnId, turn: event.turn });
  }
  flush();
  const last = items.at(-1);
  if (input.running && last?.kind === "work") items[items.length - 1] = { ...last, live: true };
  if (input.plan) items.push({ kind: "plan", key: "plan", plan: input.plan });
  return items;
}

/** "Ran 3 commands, edited 2 files" style summary for a collapsed work group. */
export function workSummary(entries: readonly Activity[]) {
  const tools = entries.length;
  const failed = entries.filter(
    (entry) => entry.status === "failed" || entry.kind === "runtime.error",
  ).length;
  const label = tools === 1 ? "1 tool" : `${tools} tools`;
  return failed ? `${label} · ${failed} failed` : label;
}
