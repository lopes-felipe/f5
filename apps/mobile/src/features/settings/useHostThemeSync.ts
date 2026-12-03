import { MobileAppearance } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useEffect } from "react";
import { useAppPreferences } from "../../core/appPreferences";
import { readCacheFile, writeCacheFile } from "../../core/cacheFiles";
import { hostTokensFrom, useHostTheme } from "../../core/hostTheme";
import { useMobileModel } from "../../core/model";
import { mobileSync } from "../../core/sync";

const decodeAppearance = Schema.decodeUnknownOption(MobileAppearance);
const FILE = "appearance.json";

function apply(serverId: string, appearance: typeof MobileAppearance.Type) {
  const tokens = hostTokensFrom(appearance);
  useHostTheme.setState({ serverId, revision: appearance.revision, tokens });
}

/**
 * Keeps the host theme in step with the paired host while "Use host theme" is on: the cached copy
 * applies at once, and the host's copy is fetched when its appearance revision changes. Without the
 * setting, the host flag or a pairing, the phone uses Graphite.
 */
export function useHostThemeSync() {
  const enabled = useAppPreferences((state) => state.useHostTheme);
  const serverId = useMobileModel((state) => state.server?.serverId);
  const supported = useMobileModel((state) => !!state.info?.appearance);
  const revision = useMobileModel((state) => state.info?.appearanceRevision);
  const ready = useMobileModel((state) => state.status === "ready");

  // Cached theme first, so a cold start doesn't flash Graphite.
  useEffect(() => {
    if (!enabled || !serverId) {
      useHostTheme.setState({ serverId: null, revision: null, tokens: null });
      return;
    }
    if (useHostTheme.getState().serverId === serverId) return;
    // Another host's theme never shows while this one's loads.
    useHostTheme.setState({ serverId: null, revision: null, tokens: null });
    let active = true;
    void readCacheFile(serverId, FILE).then((stored) => {
      const appearance = decodeAppearance(stored);
      if (active && appearance._tag === "Some" && useHostTheme.getState().serverId !== serverId)
        apply(serverId, appearance.value);
    });
    return () => {
      active = false;
    };
  }, [enabled, serverId]);

  useEffect(() => {
    if (!enabled || !serverId || !ready) return;
    if (!supported) {
      useHostTheme.setState({ serverId: null, revision: null, tokens: null });
      return;
    }
    const current = useHostTheme.getState();
    if (current.serverId === serverId && current.revision && current.revision === revision) return;
    let active = true;
    mobileSync.rpc("getAppearance", {}).then(
      (response) => {
        const appearance = decodeAppearance(response);
        if (!active || appearance._tag !== "Some") return;
        apply(serverId, appearance.value);
        void writeCacheFile(serverId, FILE, appearance.value).catch(() => {});
      },
      () => {
        // Keep whatever theme is showing; the next revision change or reconnect tries again.
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, ready, revision, serverId, supported]);
}
