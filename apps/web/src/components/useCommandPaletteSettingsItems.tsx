import { useNavigate } from "@tanstack/react-router";
import { SettingsIcon, ToggleLeftIcon, ToggleRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../hooks/settingsSelection";
import { type UnifiedWebSettings, useSettings, useUpdateSettings } from "../hooks/useSettings";
import { isMacPlatform } from "../lib/utils";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "./CommandPalette.logic";
import {
  settingToggleAvailable,
  useSettingsItemVisibility,
} from "./settings/settingsItemVisibility";
import type { SettingsItemDescriptor } from "./settings/settingsSearch";

type SettingsRegistryModule = typeof import("./settings/settingsCategories");

const MAX_SETTINGS_RESULTS = 5;
const OPEN_IN_SETTINGS_HINT =
  typeof navigator !== "undefined" && isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+Enter";
const MIN_QUERY_LENGTH = 2;

/** Loaded on first use so the descriptors stay out of the palette's own chunk. */
let registryPromise: Promise<SettingsRegistryModule> | null = null;
function loadSettingsRegistry(): Promise<SettingsRegistryModule> {
  // A failed chunk load (offline, or a stale chunk after a deploy) isn't cached, so the
  // next palette query tries again.
  registryPromise ??= import("./settings/settingsCategories").catch((error: unknown) => {
    registryPromise = null;
    throw error;
  });
  return registryPromise;
}

function isBooleanBinding(descriptor: SettingsItemDescriptor): boolean {
  return (
    descriptor.binding !== undefined &&
    typeof DEFAULT_UNIFIED_WEB_SETTINGS[descriptor.binding.key] === "boolean"
  );
}

/**
 * The palette's Settings group: the best settings matches for `query`. A boolean setting
 * toggles on Enter and keeps the palette open, with "Open in Settings" at the end of its
 * row; any other setting opens its row in Settings.
 */
export function useCommandPaletteSettingsItems(options: {
  readonly query: string;
  readonly enabled: boolean;
  readonly onClose: () => void;
}): CommandPaletteActionItem[] {
  const { onClose } = options;
  const navigate = useNavigate();
  const { updateSettings } = useUpdateSettings();
  const trimmedQuery = options.query.trim();
  const active = options.enabled && trimmedQuery.length >= MIN_QUERY_LENGTH;
  const [registry, setRegistry] = useState<SettingsRegistryModule | null>(null);

  useEffect(() => {
    if (!active || registry) return;
    let cancelled = false;
    loadSettingsRegistry().then(
      (module) => {
        if (!cancelled) setRegistry(module);
      },
      () => {
        // The group stays empty; the next query retries the import.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, registry]);

  const isItemVisible = useSettingsItemVisibility();
  const results = useMemo(
    () =>
      active && registry
        ? registry.filterSettingsItems(trimmedQuery, {
            limit: MAX_SETTINGS_RESULTS,
            visible: isItemVisible,
          })
        : [],
    [active, isItemVisible, registry, trimmedQuery],
  );
  // Per result: [stored value, whether the toggle's prerequisite holds].
  const booleanStates = useSettings(
    useCallback(
      (settings: UnifiedWebSettings) =>
        results.map((descriptor) =>
          isBooleanBinding(descriptor)
            ? `${settings[descriptor.binding!.key] === true}:${settingToggleAvailable(descriptor.id, settings)}`
            : "",
        ),
      [results],
    ),
  );

  return useMemo(() => {
    if (!registry) return [];
    const openInSettings = (descriptor: SettingsItemDescriptor) => {
      onClose();
      // Items that moved out of Settings open where they live now.
      if (descriptor.destination) {
        void navigate({
          to: descriptor.destination.to,
          search: {
            ...descriptor.destination.search,
            ...(descriptor.destination.to === "/usage" ? {} : { item: descriptor.id }),
          } as never,
        });
        return;
      }
      void navigate({
        to: "/settings",
        search: { category: descriptor.category, item: descriptor.id },
      });
    };
    return results.map((descriptor, index): CommandPaletteActionItem => {
      const pageLabel = registry.settingsItemPageLabel(descriptor);
      const base = {
        kind: "action" as const,
        value: `setting:${descriptor.id}`,
        searchTerms: [descriptor.label, descriptor.description, ...descriptor.keywords],
        title: descriptor.label,
      };
      const [stored, available] = (booleanStates[index] ?? "").split(":");
      if (isBooleanBinding(descriptor) && available === "true") {
        const { key, invert = false } = descriptor.binding!;
        // What the Settings row shows, which an inverted binding negates.
        const on = (stored === "true") !== invert;
        return {
          ...base,
          description: `${pageLabel} · ${on ? "On" : "Off"} · Enter turns it ${on ? "off" : "on"} · ${OPEN_IN_SETTINGS_HINT} opens it`,
          icon: on ? (
            <ToggleRightIcon className={ITEM_ICON_CLASS} />
          ) : (
            <ToggleLeftIcon className={ITEM_ICON_CLASS} />
          ),
          keepOpen: true,
          run: () => updateSettings({ [key]: invert ? on : !on }),
          trailingAction: { label: "Open in Settings", run: () => openInSettings(descriptor) },
        };
      }
      return {
        ...base,
        description: `${pageLabel} · ${descriptor.description}`,
        icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
        run: async () => openInSettings(descriptor),
      };
    });
  }, [booleanStates, navigate, onClose, registry, results, updateSettings]);
}
