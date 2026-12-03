import { create } from "zustand";

/** A palette export request older than this is dropped instead of firing later. */
export const SETTINGS_EXPORT_REQUEST_TTL_MS = 10_000;

/**
 * Set by the command palette's "Export settings" before it opens the Transfer settings card,
 * which then saves the file. Kept apart from the card so the palette stays small. The request
 * expires, so a navigation that fails or never mounts the card cannot export much later.
 */
export const useSettingsTransferRequest = create<{
  /** When the export was requested (ms since epoch), or null. */
  readonly exportRequestedAt: number | null;
  readonly requestExport: () => void;
  readonly clear: () => void;
}>((set) => ({
  exportRequestedAt: null,
  requestExport: () => set({ exportRequestedAt: Date.now() }),
  clear: () => set({ exportRequestedAt: null }),
}));
