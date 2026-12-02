import { create } from "zustand";
import { useMobileModel } from "./model";

/**
 * Whether this phone's notification previews are on, as last read from the connected host. Widgets
 * show conversation titles only while it is true. Null until the host has answered.
 */
export const usePreviewsPreference = create<{ previews: boolean | null }>(() => ({
  previews: null,
}));

// Each host keeps its own setting: another host's answer doesn't apply.
useMobileModel.subscribe((state, previous) => {
  if (state.server?.serverId !== previous.server?.serverId)
    usePreviewsPreference.setState({ previews: null });
});
