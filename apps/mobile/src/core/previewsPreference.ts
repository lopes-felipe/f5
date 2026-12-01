import { create } from "zustand";

/**
 * Whether this phone's notification previews are on, as last read from the host. Widgets show
 * conversation titles only while it is true. Null until the host has answered.
 */
export const usePreviewsPreference = create<{ previews: boolean | null }>(() => ({
  previews: null,
}));
