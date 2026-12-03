import { createContext, useContext } from "react";

/**
 * Whether the settings page rendering this component is the one on screen. Visited pages
 * stay mounted while hidden, so live work (polling, watches) should check this. Defaults to
 * true outside Settings.
 */
export const SettingsPanelActiveContext = createContext(true);

export function useSettingsPanelActive(): boolean {
  return useContext(SettingsPanelActiveContext);
}
