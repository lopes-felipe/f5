import type { ResolvedKeybindingsConfig, ServerConfig } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";

import { resolveAndPersistPreferredEditor } from "../../editorPreferences";
import { findKeybindingConflicts } from "../../lib/keybindingConflicts";
import { serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { ensureNativeApi } from "../../nativeApi";

const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];

function selectKeybindingConfig(config: ServerConfig) {
  return {
    keybindings: config.keybindings,
    customKeybindings: config.customKeybindings,
    keybindingsConfigPath: config.keybindingsConfigPath,
    availableEditors: config.availableEditors,
  };
}

/** The resolved keybindings and their conflicts, read without subscribing to the rest of the config. */
export function useSettingsKeybindings() {
  const { data } = useQuery({ ...serverConfigQueryOptions(), select: selectKeybindingConfig });
  const keybindings = data?.keybindings ?? EMPTY_KEYBINDINGS;
  const customKeybindings = data?.customKeybindings ?? [];
  const keybindingConflicts = useMemo(() => findKeybindingConflicts(keybindings), [keybindings]);
  return {
    keybindings,
    customKeybindings,
    keybindingConflicts,
    keybindingsConfigPath: data?.keybindingsConfigPath ?? null,
    availableEditors: data?.availableEditors,
  } as const;
}

/** Opens the keybindings file in the preferred editor and tracks that request. */
export function useOpenKeybindingsFile() {
  const { keybindingsConfigPath, availableEditors } = useSettingsKeybindings();
  const [isOpeningKeybindings, setIsOpeningKeybindings] = useState(false);
  const [openKeybindingsError, setOpenKeybindingsError] = useState<string | null>(null);

  const openKeybindingsFile = useCallback(() => {
    if (!keybindingsConfigPath) {
      return;
    }
    setOpenKeybindingsError(null);
    setIsOpeningKeybindings(true);
    const editor = resolveAndPersistPreferredEditor(availableEditors ?? []);
    if (!editor) {
      setOpenKeybindingsError("No available editors found.");
      setIsOpeningKeybindings(false);
      return;
    }
    void ensureNativeApi()
      .shell.openInEditor(keybindingsConfigPath, editor)
      .catch((error) => {
        setOpenKeybindingsError(
          error instanceof Error ? error.message : "Unable to open keybindings file.",
        );
      })
      .finally(() => {
        setIsOpeningKeybindings(false);
      });
  }, [availableEditors, keybindingsConfigPath]);

  return {
    keybindingsConfigPath,
    isOpeningKeybindings,
    openKeybindingsError,
    openKeybindingsFile,
  } as const;
}
