import { applicationId } from "expo-application";
import Constants from "expo-constants";
import { useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { useMobileModel } from "../core/model";
import { usePreviewsPreference } from "../core/previewsPreference";
import { mobileSync } from "../core/sync";
import { useContentHidden } from "../features/security/AppLock";
import { f5Native, readShareOutbox } from "./f5Native";
import {
  canFollowThreads,
  forgetFollowedThread,
  syncFollowedThreads,
  updateFollowedThreads,
} from "./liveActivities";
import { widgetSnapshot } from "./widgetSnapshot";

const SNAPSHOT_DELAY_MS = 1000;

/** Keeps the widgets' App Group snapshot in step with the Inbox. */
function useWidgetSnapshot() {
  const shell = useMobileModel((state) => state.shell);
  const visits = useMobileModel((state) => state.visits);
  const serverId = useMobileModel((state) => state.server?.serverId);
  const live = useMobileModel((state) => state.status === "ready");
  const previews = usePreviewsPreference((state) => state.previews);
  const written = useRef("");
  const writtenFor = useRef(serverId);
  useEffect(() => {
    if (!f5Native) return;
    // Switching hosts clears the widgets until the new host's data arrives.
    if (writtenFor.current !== serverId && written.current !== "") {
      written.current = "";
      f5Native.writeAppGroupSnapshot("null");
    }
    writtenFor.current = serverId;
    if (!serverId) {
      if (written.current !== "") {
        written.current = "";
        f5Native.writeAppGroupSnapshot("null");
      }
      return;
    }
    // Only live data reaches the widgets; the offline cache would show stale counts as current.
    if (!shell || !live) return;
    const timer = setTimeout(() => {
      const snapshot = widgetSnapshot({
        shell,
        serverId,
        visits,
        previews: previews === true,
        now: Date.now(),
      });
      const { updatedAt: _updatedAt, ...comparable } = snapshot;
      const key = JSON.stringify(comparable);
      if (key === written.current) return;
      written.current = key;
      f5Native?.writeAppGroupSnapshot(JSON.stringify(snapshot));
    }, SNAPSHOT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [live, previews, serverId, shell, visits]);
}

/** Registers Live Activity tokens with the host and keeps followed activities current. */
function useLiveActivityBridge() {
  const ready = useMobileModel((state) => state.status === "ready");
  const supported = useMobileModel((state) => !!state.info?.liveActivities);
  const shell = useMobileModel((state) => state.shell);
  // The latest token per activity. The host keeps tokens in memory, so all of them are sent again
  // on every connection; an activity's entry goes when the activity ends.
  const tokens = useRef(new Map<string, { activityId: string; threadId: string; token: string }>());
  const pushToStart = useRef<string | null>(null);

  useEffect(() => {
    if (!f5Native) return;
    void syncFollowedThreads();
    const send = (entry: { activityId: string; threadId: string; token: string }) => {
      if (useMobileModel.getState().status !== "ready" || !canFollowThreads()) return;
      void mobileSync.rpc("registerLiveActivityToken", entry).catch(() => {});
    };
    const subscriptions = [
      f5Native.addListener("onPushToStartToken", ({ token }) => {
        pushToStart.current = token;
        if (useMobileModel.getState().status === "ready" && canFollowThreads()) void register();
      }),
      f5Native.addListener("onActivityToken", (entry) => {
        tokens.current.set(entry.activityId, entry);
        send(entry);
      }),
      f5Native.addListener("onActivityEnded", ({ activityId, threadId }) => {
        tokens.current.delete(activityId);
        forgetFollowedThread(activityId);
        void mobileSync.rpc("endLiveActivity", { threadId, activityId }).catch(() => {});
      }),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, []);

  async function register() {
    if (!applicationId) return;
    const environment =
      Constants.expoConfig?.extra?.pushEnvironment === "sandbox" ? "sandbox" : "production";
    await mobileSync
      .rpc("registerLiveActivity", {
        pushToStartToken: pushToStart.current,
        environment,
        bundleId: applicationId,
      })
      .catch(() => {});
  }

  // The host keeps tokens in memory: register again on every connection, then replay each
  // activity's latest token.
  useEffect(() => {
    if (!f5Native || !ready || !supported) return;
    void register().then(() => {
      for (const entry of tokens.current.values())
        void mobileSync.rpc("registerLiveActivityToken", entry).catch(() => {});
    });
  }, [ready, supported]);

  const previews = usePreviewsPreference((state) => state.previews);
  useEffect(() => {
    if (shell) updateFollowedThreads(shell.threads);
  }, [previews, shell]);
}

/** Opens the newest shared item when F5 comes to the foreground. */
function useShareOutbox() {
  const router = useRouter();
  const active = useMobileModel((state) => state.active);
  const paired = useMobileModel((state) => !!state.server);
  // Shared items wait until F5 is unlocked.
  const hidden = useContentHidden();
  useEffect(() => {
    if (!f5Native || !active || !paired || hidden) return;
    const newest = readShareOutbox()
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
      .at(0);
    if (newest) router.push({ pathname: "/share/[id]", params: { id: newest.id } });
  }, [active, hidden, paired, router]);
}

/**
 * Connects the app to its native extensions: widget snapshots, Live Activities and the share
 * outbox. Does nothing in builds without the native module.
 */
export function useNativeBridge() {
  useWidgetSnapshot();
  useLiveActivityBridge();
  useShareOutbox();
}
