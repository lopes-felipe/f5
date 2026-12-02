import { useNavigate } from "@tanstack/react-router";
import { SettingsIcon, ToggleLeftIcon, ToggleRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../hooks/settingsSelection";
import { type UnifiedWebSettings, useSettings, useUpdateSettings } from "../hooks/useSettings";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "./CommandPalette.logic";
import type { SettingsItemDescriptor } from "./settings/settingsSearch";

type SettingsRegistryModule = typeof import("./settings/settingsCategories");

const MAX_SETTINGS_RESULTS = 5;
const MIN_QUERY_LENGTH = 2;

/** Loaded on first use so the descriptors stay out of the palette's own chunk. */
let registryPromise: Promise<SettingsRegistryModule> | null = null;
function loadSettingsRegistry(): Promise<SettingsRegistryModule> {
  registryPromise ??= import("./settings/settingsCategories");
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
    void loadSettingsRegistry().then((module) => {
      if (!cancelled) setRegistry(module);
    });
    return () => {
      cancelled = true;
    };
  }, [active, registry]);

  const results = useMemo(
    () =>
      active && registry
        ? registry.filterSettingsItems(trimmedQuery, { limit: MAX_SETTINGS_RESULTS })
        : [],
    [active, registry, trimmedQuery],
  );
  const booleanKeys = useMemo(
    () => results.filter(isBooleanBinding).map((descriptor) => descriptor.binding!.key),
    [results],
  );
  const booleanValues = useSettings(
    useCallback(
      (settings: UnifiedWebSettings) => booleanKeys.map((key) => settings[key] === true),
      [booleanKeys],
    ),
  );

  return useMemo(() => {
    if (!registry) return [];
    const openInSettings = (descriptor: SettingsItemDescriptor) => {
      onClose();
      void navigate({
        to: "/settings",
        search: { category: descriptor.category, item: descriptor.id },
      });
    };
    return results.map((descriptor): CommandPaletteActionItem => {
      const pageLabel = registry.SETTINGS_CATEGORY_LABELS[descriptor.category];
      const base = {
        kind: "action" as const,
        value: `setting:${descriptor.id}`,
        searchTerms: [descriptor.label, descriptor.description, ...descriptor.keywords],
        title: descriptor.label,
      };
      if (isBooleanBinding(descriptor)) {
        const key = descriptor.binding!.key;
        const on = booleanValues[booleanKeys.indexOf(key)] ?? false;
        return {
          ...base,
          description: `${pageLabel} · ${on ? "On" : "Off"} · Enter turns it ${on ? "off" : "on"}`,
          icon: on ? (
            <ToggleRightIcon className={ITEM_ICON_CLASS} />
          ) : (
            <ToggleLeftIcon className={ITEM_ICON_CLASS} />
          ),
          keepOpen: true,
          run: () => updateSettings({ [key]: !on }),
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
  }, [booleanKeys, booleanValues, navigate, onClose, registry, results, updateSettings]);
}
