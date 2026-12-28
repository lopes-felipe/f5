import type { ThreadId } from "@t3tools/contracts";
import type { ContinuationLink } from "../../continuationLinks";
import type { ThreadListItem } from "../../types";
import type { SidebarWorkflowEntry } from "./sidebarLists";

type Child<T> = { key: string; thread: T } | { key: string; entry: SidebarWorkflowEntry };

/** Group only the current project's active rows. Shelves and Recent stay independent. */
export function groupContinuations<T extends Pick<ThreadListItem, "id" | "pinnedAt">>(
  links: readonly ContinuationLink[],
  threads: readonly T[],
  workflows: readonly SidebarWorkflowEntry[],
  stageThreads: ReadonlyMap<string, readonly { id: ThreadId }[]>,
) {
  const groups = new Map<string, Child<T>[]>();
  const nested = new Set<string>();
  if (!links.length) return { groups, nested };
  const rows = new Map<string, Child<T>>();
  const sourceKeys = new Map<ThreadId, string>();
  for (const thread of threads) {
    const key = "thread:" + thread.id;
    sourceKeys.set(thread.id, key);
    rows.set(key, { key, thread });
  }
  for (const entry of workflows) {
    const key = "workflow:" + entry.workflow.id;
    rows.set(key, { key, entry });
    for (const thread of stageThreads.get(entry.workflow.id) ?? []) sourceKeys.set(thread.id, key);
  }
  const parents = new Map<string, string>();
  for (const { child, threadId } of links) {
    const row = rows.get(child);
    const parent = sourceKeys.get(threadId);
    if (!row || !parent || child === parent || parents.has(child)) continue;
    if ("thread" in row && row.thread.pinnedAt) continue;
    parents.set(child, parent);
  }
  // Flatten chains for display only. Unlinking a row keeps its own descendants.
  // A malformed cycle in local storage must never hide real project rows.
  const roots = new Map<string, string | null>();
  for (const key of parents.keys()) {
    let root = key;
    const path = new Set<string>();
    while (parents.has(root) && !roots.has(root) && !path.has(root)) {
      path.add(root);
      root = parents.get(root)!;
    }
    const resolved = path.has(root) ? null : roots.has(root) ? roots.get(root)! : root;
    for (const step of path) roots.set(step, resolved);
    if (!resolved) continue;
    const list = groups.get(resolved) ?? [];
    list.push(rows.get(key)!);
    groups.set(resolved, list);
    nested.add(key);
  }
  return { groups, nested };
}
