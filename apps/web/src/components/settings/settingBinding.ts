import { replaceEqualDeep } from "@tanstack/react-query";
import { useCallback } from "react";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../../hooks/settingsSelection";
import { type UnifiedWebSettings, useSettings, useUpdateSettings } from "../../hooks/useSettings";
import type { SettingsItemBinding, SettingsItemDescriptor } from "./settingsSearch";

/** True when `value` differs structurally from `defaultValue`. */
export function isSettingValueModified(value: unknown, defaultValue: unknown): boolean {
  // `replaceEqualDeep` returns its first argument when both are structurally equal.
  return replaceEqualDeep(defaultValue, value) !== defaultValue;
}

export function settingBindingDefault(binding: SettingsItemBinding): unknown {
  return DEFAULT_UNIFIED_WEB_SETTINGS[binding.key];
}

export function isSettingModified(
  settings: UnifiedWebSettings,
  descriptor: Pick<SettingsItemDescriptor, "binding">,
): boolean {
  const { binding } = descriptor;
  return binding
    ? isSettingValueModified(settings[binding.key], settingBindingDefault(binding))
    : false;
}

/** Ids of the descriptors whose bound setting differs from its default, in input order. */
export function modifiedSettingIds(
  settings: UnifiedWebSettings,
  descriptors: ReadonlyArray<SettingsItemDescriptor>,
): string[] {
  return descriptors
    .filter((descriptor) => isSettingModified(settings, descriptor))
    .map((descriptor) => descriptor.id);
}

export interface SettingBindingState {
  readonly value: unknown;
  readonly defaultValue: unknown;
  readonly modified: boolean;
  readonly reset: () => void;
}

/** The bound setting's value against its default, with a reset that writes the default. */
export function useSettingBindingState(binding: SettingsItemBinding): SettingBindingState {
  const { key } = binding;
  const value = useSettings(useCallback((settings: UnifiedWebSettings) => settings[key], [key]));
  const { updateSettings } = useUpdateSettings();
  const defaultValue = settingBindingDefault(binding);
  const reset = useCallback(
    () => void updateSettings({ [key]: DEFAULT_UNIFIED_WEB_SETTINGS[key] }),
    [key, updateSettings],
  );
  return {
    value,
    defaultValue,
    modified: isSettingValueModified(value, defaultValue),
    reset,
  };
}
