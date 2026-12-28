import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createSafeZustandStorage } from "./lib/safeStorage";

// Local sidebar layout only. Never infer links from prompts or use them for read grants.
export function continuationScope(
  profileId: string | null,
  environmentId: string,
  projectId: ProjectId,
) {
  return JSON.stringify([profileId, environmentId, projectId]);
}

export interface ContinuationOrigin {
  scope: string;
  threadId: ThreadId;
}

export function isContinuationOrigin(value: unknown): value is ContinuationOrigin {
  return (
    !!value &&
    typeof value === "object" &&
    "scope" in value &&
    typeof value.scope === "string" &&
    "threadId" in value &&
    typeof value.threadId === "string"
  );
}

export type ContinuationLink = ContinuationOrigin & { child: string };

interface ContinuationLinks {
  links: ContinuationLink[];
  link: (origin: ContinuationOrigin, child: string) => void;
  unlink: (scope: string, child: string) => void;
}

export const useContinuationLinks = create<ContinuationLinks>()(
  persist(
    (set) => ({
      links: [],
      link: ({ scope, threadId }, child) =>
        set(({ links }) => ({
          links: [
            { scope, threadId, child },
            ...links.filter((l) => l.scope !== scope || l.child !== child),
          ],
        })),
      unlink: (scope, child) =>
        set(({ links }) => ({
          links: links.filter((l) => l.scope !== scope || l.child !== child),
        })),
    }),
    {
      name: "f5:sidebar-continuations:v1",
      storage: createJSONStorage(() => createSafeZustandStorage()),
      partialize: ({ links }) => ({ links }),
      merge: (stored, current) => {
        const links = (stored as { links?: unknown } | null)?.links;
        return Array.isArray(links)
          ? {
              ...current,
              links: links.filter(
                (item) =>
                  isContinuationOrigin(item) && "child" in item && typeof item.child === "string",
              ),
            }
          : current;
      },
    },
  ),
);
