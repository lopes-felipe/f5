import type { ProfileId } from "@t3tools/contracts";
import { DownloadIcon, UploadIcon } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APP_VERSION } from "../../branding";
import { pickSettings } from "../../hooks/settingsSelection";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { downloadTextFile } from "../../lib/downloadTextFile";
import { readNativeApi } from "../../nativeApi";
import { useProfileState } from "../../profileState";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SettingsCard } from "./SettingsCard";
import { SettingsImportDialog } from "./SettingsImportDialog";
import { useSettingsTransferRequest } from "./settingsTransferRequest";
import {
  buildSettingsExport,
  parseSettingsTransfer,
  planSettingsImport,
  SETTINGS_TRANSFER_KEYS,
  SETTINGS_TRANSFER_MAX_BYTES,
  settingsExportFilename,
  type SettingsImportChange,
  type SettingsImportPlan,
  settingsImportPatches,
} from "./settingsTransfer";

const selectTransferSettings = pickSettings(SETTINGS_TRANSFER_KEYS);

const PROFILE_COPY_NOTICE =
  "Interface settings (appearance, chat, notifications) aren't included; use Export in that profile to bring them over.";

interface PendingImport {
  readonly title: string;
  readonly notice?: string;
  readonly plan: SettingsImportPlan;
}

/** Export, import and copy-from-profile for settings, on the Data & backup page. */
export function TransferSettingsCard() {
  const settings = useSettings(selectTransferSettings);
  const { updateSettings } = useUpdateSettings();
  const active = useProfileState((state) => state.active);
  const profiles = useProfileState((state) => state.profiles);
  const otherProfiles = useMemo(() => profiles.filter((profile) => !profile.isActive), [profiles]);
  const canCopyFromProfile = readNativeApi()?.profiles?.readSettingsTransfer !== undefined;
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [pending, setPending] = useState<PendingImport | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const exportSettings = () => {
    const now = new Date();
    // Only the picked keys are read, so the export covers exactly the transferable settings.
    const payload = buildSettingsExport(settings, { appVersion: APP_VERSION, now });
    downloadTextFile(
      settingsExportFilename(active?.name ?? null, now),
      `${JSON.stringify(payload, null, 2)}\n`,
      "application/json",
    );
  };

  const pendingExport = useSettingsTransferRequest((state) => state.pendingExport);
  const clearRequest = useSettingsTransferRequest((state) => state.clear);
  const exportForPalette = useEffectEvent(exportSettings);
  useEffect(() => {
    if (!pendingExport) return;
    clearRequest();
    exportForPalette();
  }, [pendingExport, clearRequest]);

  const openPreview = (next: PendingImport) => {
    setPending(next);
    setDialogOpen(true);
  };

  const importFile = async (file: File) => {
    if (file.size > SETTINGS_TRANSFER_MAX_BYTES) {
      toastManager.add({
        type: "error",
        title: "Couldn't import settings",
        description: "This file is larger than 1 MB.",
      });
      return;
    }
    const parsed = parseSettingsTransfer(await file.text());
    if (!parsed.ok) {
      toastManager.add({
        type: "error",
        title: "Couldn't import settings",
        description: parsed.error,
      });
      return;
    }
    openPreview({
      title: `Import settings from ${file.name}`,
      plan: planSettingsImport(parsed.payload, settings),
    });
  };

  const copyFromProfile = async (profileId: ProfileId, name: string) => {
    const api = readNativeApi()?.profiles;
    if (!api?.readSettingsTransfer) return;
    try {
      const transfer = await api.readSettingsTransfer({ profileId });
      openPreview({
        title: `Copy settings from ${name}`,
        notice: PROFILE_COPY_NOTICE,
        plan: planSettingsImport({ server: transfer.server }, settings),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: `Couldn't read ${name}'s settings`,
        description: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  const apply = (changes: ReadonlyArray<SettingsImportChange>) => {
    const { apply: patch, undo } = settingsImportPatches(changes);
    setDialogOpen(false);
    void updateSettings(patch);
    toastManager.add({
      type: "success",
      title: `Changed ${changes.length} setting${changes.length === 1 ? "" : "s"}`,
      actionProps: { children: "Undo", onClick: () => void updateSettings(undo) },
    });
  };

  return (
    <SettingsCard
      settingId="storage.transfer"
      title="Transfer settings"
      description="Save your changed settings to a file, or bring them in from a file or another profile. Secrets, paths, provider instances and project settings are never included."
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="outline" onClick={exportSettings}>
          <DownloadIcon />
          Export
        </Button>
        <Button size="xs" variant="outline" onClick={() => fileInput.current?.click()}>
          <UploadIcon />
          Import
        </Button>
        {canCopyFromProfile && otherProfiles.length > 0 ? (
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="outline" />}>
              Copy from profile
            </MenuTrigger>
            <MenuPopup align="start">
              {otherProfiles.map((profile) => (
                <MenuItem
                  key={profile.id}
                  onClick={() => void copyFromProfile(profile.id, profile.name)}
                >
                  {profile.name}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          aria-label="Settings file to import"
          className="hidden"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void importFile(file);
          }}
        />
      </div>
      <SettingsImportDialog
        open={dialogOpen}
        title={pending?.title ?? "Import settings"}
        notice={pending?.notice}
        plan={pending?.plan ?? null}
        onOpenChange={setDialogOpen}
        onApply={apply}
      />
    </SettingsCard>
  );
}
