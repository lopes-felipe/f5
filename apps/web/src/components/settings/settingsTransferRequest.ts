import { create } from "zustand";

/**
 * Set by the command palette's "Export settings" before it opens the Transfer settings card,
 * which then saves the file. Kept apart from the card so the palette stays small.
 */
export const useSettingsTransferRequest = create<{
  readonly pendingExport: boolean;
  readonly requestExport: () => void;
  readonly clear: () => void;
}>((set) => ({
  pendingExport: false,
  requestExport: () => set({ pendingExport: true }),
  clear: () => set({ pendingExport: false }),
}));
