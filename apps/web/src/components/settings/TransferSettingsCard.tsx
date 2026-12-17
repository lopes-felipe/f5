import type { ProfileId, ServerConfig } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { DownloadIcon, UploadIcon } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APP_VERSION } from "../../branding";
import { pickSettings } from "../../hooks/settingsSelection";
import { splitSettingsPatch, useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { downloadTextFile } from "../../lib/downloadTextFile";
import { serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { readNativeApi } from "../../nativeApi";
import { useProfileState } from "../../profileState";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SettingsCard } from "./SettingsCard";
import { SettingsImportDialog } from "./SettingsImportDialog";
import {
  SETTINGS_EXPORT_REQUEST_TTL_MS,
  useSettingsTransferRequest,
} from "./settingsTransferRequest";
import {
  buildSettingsExport,
  guardedSettingsUndoPatch,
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
const selectProviderInstanceIds = (config: ServerConfig) =>
  config.providers.map((provider) => provider.instanceId as string);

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
  // Read by Undo when it runs, so it sees changes made after the import.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const textGenerators = useSettings((current) => current.textGenerators);
  // Until the server config arrives, server settings are only their defaults.
  const providerInstanceIds = useQuery({
    ...serverConfigQueryOptions(),
    select: selectProviderInstanceIds,
  }).data;
  const serverConfigLoaded = providerInstanceIds !== undefined;
  const availableInstanceIds = useMemo(
    () =>
      providerInstanceIds === undefined
        ? undefined
        : new Set<string>([...providerInstanceIds, ...Object.keys(textGenerators)]),
    [providerInstanceIds, textGenerators],
  );
  const { updateSettings } = useUpdateSettings();
  const active = useProfileState((state) => state.active);
  const profiles = useProfileState((state) => state.profiles);
  // A Linux VM profile keeps its settings on the guest disk, which the host cannot read.
  const otherProfiles = useMemo(
    () =>
      profiles.filter(
        (profile) => !profile.isActive && profile.executionEnvironment !== "linux-vm",
      ),
    [profiles],
  );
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

  const exportRequestedAt = useSettingsTransferRequest((state) => state.exportRequestedAt);
  const clearRequest = useSettingsTransferRequest((state) => state.clear);
  const exportForPalette = useEffectEvent(exportSettings);
  useEffect(() => {
    // Wait for the server config, or the export would carry no server settings.
    if (exportRequestedAt === null || !serverConfigLoaded) return;
    clearRequest();
    if (Date.now() - exportRequestedAt > SETTINGS_EXPORT_REQUEST_TTL_MS) return;
    exportForPalette();
  }, [exportRequestedAt, serverConfigLoaded, clearRequest]);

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
    let text: string;
    try {
      text = await file.text();
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "Couldn't import settings",
        description:
          `This file could not be read. ${cause instanceof Error ? cause.message : ""}`.trim(),
      });
      return;
    }
    const parsed = parseSettingsTransfer(text);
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
      plan: planSettingsImport(parsed.payload, settings, { availableInstanceIds }),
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
        plan: planSettingsImport({ server: transfer.server }, settings, { availableInstanceIds }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: `Couldn't read ${name}'s settings`,
        description: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  const apply = async (changes: ReadonlyArray<SettingsImportChange>) => {
    const { apply: patch } = settingsImportPatches(changes);
    setDialogOpen(false);
    const undo = () => void updateSettings(guardedSettingsUndoPatch(changes, settingsRef.current));
    try {
      // Interface settings apply at once; this waits for the server to store the rest.
      await updateSettings(patch, { reportErrors: false });
    } catch (cause) {
      const serverKeys = new Set(Object.keys(splitSettingsPatch(patch).serverPatch));
      const appliedCount = changes.filter((change) => !serverKeys.has(change.key)).length;
      toastManager.add({
        type: "error",
        title: "Couldn't import all settings",
        description: `${
          appliedCount > 0
            ? `${appliedCount} interface setting${appliedCount === 1 ? " was" : "s were"} changed, but`
            : "Nothing was changed:"
        } F5 couldn't save the rest. ${cause instanceof Error ? cause.message : String(cause)}`,
        ...(appliedCount > 0 ? { actionProps: { children: "Undo", onClick: undo } } : {}),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: `Changed ${changes.length} setting${changes.length === 1 ? "" : "s"}`,
      actionProps: { children: "Undo", onClick: undo },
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
        onApply={(changes) => void apply(changes)}
      />
    </SettingsCard>
  );
}
