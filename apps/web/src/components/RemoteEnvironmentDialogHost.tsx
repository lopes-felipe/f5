import type { RemoteEnvironmentRecord } from "@t3tools/contracts";
import { useEffect } from "react";
import { create } from "zustand";
import { useRemoteEnvironments } from "../remoteEnvironments";
import { RemoteEnvironmentDialog } from "./settings/RemoteEnvironmentDialog";

const useRemoteDialog = create<{
  open: boolean;
  onSaved: ((row: RemoteEnvironmentRecord) => void) | undefined;
}>(() => ({ open: false, onSaved: undefined }));

/**
 * Open Add remote over the current view, from the command palette or Add project, without
 * navigating to Settings. `onSaved` receives the new remote, for example to select it.
 */
export function openAddRemoteDialog(onSaved?: (row: RemoteEnvironmentRecord) => void) {
  useRemoteDialog.setState({ open: true, onSaved });
}

export function RemoteEnvironmentDialogHost() {
  const { enabled } = useRemoteEnvironments();
  const { open, onSaved } = useRemoteDialog();
  // A dialog hidden while the feature is off (for example during a server reconnect) must
  // not reopen by itself when it comes back.
  useEffect(() => {
    if (!enabled) useRemoteDialog.setState({ open: false, onSaved: undefined });
  }, [enabled]);
  if (!enabled) return null;
  return (
    <RemoteEnvironmentDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) useRemoteDialog.setState({ open: false, onSaved: undefined });
      }}
      {...(onSaved ? { onSaved } : {})}
    />
  );
}
