import { type ComponentType, createContext, useContext } from "react";

import type { SettingsItemDescriptor } from "./settingsSearch";

export type BoundSettingsItemDescriptor = SettingsItemDescriptor & {
  readonly binding: NonNullable<SettingsItemDescriptor["binding"]>;
};

/**
 * The settings registry, provided by the global-scope Settings page. Rows read it to show
 * the modified dot and reset button for their `settingId`; outside Settings (or in a
 * project scope, which has its own override UI) there is no provider and rows stay plain.
 *
 * The adornments arrive through the context, so `SettingsCard` itself never imports the
 * settings stores: it is also used outside Settings.
 */
export interface SettingsRegistry {
  readonly getDescriptor: (id: string) => SettingsItemDescriptor | null;
  readonly descriptors: ReadonlyArray<SettingsItemDescriptor>;
  /** The item the route points at. */
  readonly routedItemId: string | null;
  /**
   * True for an advanced item while its page hides advanced rows. Rows and cards with that
   * `settingId` render nothing until "Show advanced" is on.
   */
  readonly isHiddenAsAdvanced: (id: string) => boolean;
  readonly ModifiedDot: ComponentType<{ readonly descriptor: BoundSettingsItemDescriptor }>;
  readonly ResetButton: ComponentType<{ readonly descriptor: BoundSettingsItemDescriptor }>;
}

export const SettingsRegistryContext = createContext<SettingsRegistry | null>(null);

export function useSettingsRegistry(): SettingsRegistry | null {
  return useContext(SettingsRegistryContext);
}
