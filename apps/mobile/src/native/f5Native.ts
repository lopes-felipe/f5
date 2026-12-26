import { requireOptionalNativeModule } from "expo";

/** Thread state shown in a Live Activity, without content unless previews are on. */
export interface ActivityState {
  readonly state: "working" | "approval" | "input" | "completed" | "failed";
  /** Unix seconds. */
  readonly startedAt: number;
  readonly toolCount: number;
  readonly summary?: string;
}

/** What widgets read from the App Group: counts, and titles only when previews are on. */
export interface WidgetSnapshot {
  readonly updatedAt: string;
  readonly serverId: string;
  readonly needsYou: number;
  readonly running: number;
  readonly threads: readonly {
    readonly id: string;
    readonly title: string | null;
    readonly state: string;
    readonly projectName: string | null;
  }[];
  /** Targets the share extension offers: recent threads and startable projects. */
  readonly shareTargets: readonly {
    readonly kind: "thread" | "project";
    readonly id: string;
    readonly title: string | null;
  }[];
}

/** One item the share extension left in the outbox. Image paths are file URLs. */
export interface ShareItem {
  readonly id: string;
  readonly createdAt: string;
  readonly target: { readonly kind: "thread" | "project"; readonly id: string } | null;
  readonly text: string;
  readonly imagePaths: readonly string[];
}

type Subscription = { remove(): void };

interface F5NativeModule {
  areActivitiesEnabled(): boolean;
  startActivity(
    serverId: string,
    threadId: string,
    title: string,
    state: ActivityState,
  ): Promise<string>;
  updateActivity(activityId: string, state: ActivityState): Promise<void>;
  endActivity(
    activityId: string,
    state: ActivityState | null,
    dismissAfterSeconds: number,
  ): Promise<void>;
  activeActivities(): Promise<{ activityId: string; threadId: string }[]>;
  writeAppGroupSnapshot(json: string): void;
  reloadWidgets(): void;
  readShareOutbox(): string;
  removeShareItem(id: string): void;
  addListener(
    event: "onPushToStartToken",
    listener: (event: { token: string }) => void,
  ): Subscription;
  addListener(
    event: "onActivityToken",
    listener: (event: { activityId: string; threadId: string; token: string }) => void,
  ): Subscription;
  addListener(
    event: "onActivityEnded",
    listener: (event: { activityId: string; threadId: string }) => void,
  ): Subscription;
}

/** The app's own native module; absent in Expo Go and in builds without the native targets. */
export const f5Native = requireOptionalNativeModule<F5NativeModule>("F5Native");

export const liveActivitiesAvailable = (() => {
  try {
    return !!f5Native?.areActivitiesEnabled();
  } catch {
    return false;
  }
})();

/** Outbox items the app hasn't turned into drafts yet; damaged entries are skipped. */
export function readShareOutbox(): ShareItem[] {
  if (!f5Native) return [];
  try {
    const parsed: unknown = JSON.parse(f5Native.readShareOutbox());
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): ShareItem[] => {
      if (typeof entry !== "object" || entry === null) return [];
      const item = entry as Record<string, unknown>;
      const target = item.target as Record<string, unknown> | null | undefined;
      if (typeof item.id !== "string" || typeof item.text !== "string") return [];
      return [
        {
          id: item.id,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
          target:
            target &&
            (target.kind === "thread" || target.kind === "project") &&
            typeof target.id === "string"
              ? { kind: target.kind, id: target.id }
              : null,
          text: item.text,
          imagePaths: Array.isArray(item.imagePaths)
            ? item.imagePaths.filter((path): path is string => typeof path === "string")
            : [],
        },
      ];
    });
  } catch {
    return [];
  }
}
