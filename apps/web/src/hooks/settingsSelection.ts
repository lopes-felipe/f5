import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { AppSettingsSchema } from "../appSettings";
import type { UnifiedWebSettings } from "./useSettings";

/** Every setting's default value. A constant, so pages can read it without subscribing. */
export const DEFAULT_UNIFIED_WEB_SETTINGS: UnifiedWebSettings = {
  ...DEFAULT_UNIFIED_SETTINGS,
  ...AppSettingsSchema.makeUnsafe({}),
} as UnifiedWebSettings;

/**
 * A stable selector that picks `keys` from the merged settings, for `useSettings`.
 * Create it once at module level: `useSettings` memoizes on selector identity, and
 * the picked object keeps its identity until one of those keys changes, so the
 * component re-renders only for the settings it shows.
 */
export function pickSettings<const K extends keyof UnifiedWebSettings>(
  keys: ReadonlyArray<K>,
): (settings: UnifiedWebSettings) => Pick<UnifiedWebSettings, K> {
  return (settings) => {
    const picked = {} as Pick<UnifiedWebSettings, K>;
    for (const key of keys) picked[key] = settings[key];
    return picked;
  };
}
