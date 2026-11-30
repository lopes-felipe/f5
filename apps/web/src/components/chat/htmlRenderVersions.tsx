import { createContext, useContext, useState, type ReactNode } from "react";
import type { HtmlRenderReference } from "@t3tools/contracts";
import { Button } from "../ui/button";

/**
 * Each superseded page mapped to the newest page that replaces it, following chains (v1 → v2
 * → v3 maps v1 and v2 to v3). References come in thread order. A second page that names an
 * already replaced page (a retry, or a race between two calls) replaces the end of its chain
 * instead, so one page never has two current versions. A cycle, which only a corrupt history
 * could hold, ends where it would repeat.
 */
export function newestHtmlRenderVersions(
  references: Iterable<Pick<HtmlRenderReference, "attachmentId" | "replaces">>,
): ReadonlyMap<string, string> {
  const replacedBy = new Map<string, string>();
  const chainEnd = (start: string) => {
    const seen = new Set([start]);
    let current = start;
    while (replacedBy.has(current) && !seen.has(replacedBy.get(current)!)) {
      current = replacedBy.get(current)!;
      seen.add(current);
    }
    return current;
  };
  for (const reference of references) {
    if (reference.replaces === undefined || reference.replaces === reference.attachmentId) continue;
    const target = chainEnd(reference.replaces);
    if (target !== reference.attachmentId) replacedBy.set(target, reference.attachmentId);
  }
  const newest = new Map<string, string>();
  for (const start of replacedBy.keys()) {
    const seen = new Set([start]);
    let current = replacedBy.get(start)!;
    while (replacedBy.has(current) && !seen.has(current)) {
      seen.add(current);
      current = replacedBy.get(current)!;
    }
    newest.set(start, current);
  }
  return newest;
}

export interface HtmlRenderVersions {
  readonly newest: ReadonlyMap<string, string>;
  /** Scrolls the thread to the page with this attachment id. */
  readonly show: (attachmentId: string) => void;
}
export const HtmlRenderVersionsContext = createContext<HtmlRenderVersions | null>(null);

export function useHtmlRenderVersions(): HtmlRenderVersions | null {
  return useContext(HtmlRenderVersionsContext);
}

/** A page a newer version replaced: one line, with the old version a click away. */
export function SupersededHtmlRender(props: {
  readonly title: string;
  readonly onShowNewest: () => void;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="min-w-0">
      <div
        role="note"
        className="flex min-w-0 items-center gap-2 py-1 text-muted-foreground text-xs"
      >
        <span className="min-w-0 truncate">
          <span className="text-foreground">{props.title}</span>: replaced by a newer version
        </span>
        <Button size="xs" variant="outline" onClick={props.onShowNewest}>
          Show newest
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Hide this version" : "Show this version"}
        </Button>
      </div>
      {expanded ? props.children : null}
    </div>
  );
}
