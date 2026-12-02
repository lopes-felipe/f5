import { RotateCcwIcon } from "lucide-react";

import { Button } from "../ui/button";
import { useSettingBindingState } from "./settingBinding";
import type { BoundSettingsItemDescriptor } from "./settingsRegistryContext";

/** A small accent dot after a row's title while its setting differs from the default. */
export function ModifiedDot({ descriptor }: { readonly descriptor: BoundSettingsItemDescriptor }) {
  const { modified } = useSettingBindingState(descriptor.binding);
  if (!modified) return null;
  return (
    <span
      role="img"
      aria-label="Changed from default"
      title="Changed from default"
      data-setting-modified-dot
      className="ml-1.5 inline-block size-1.5 shrink-0 translate-y-[-0.1rem] rounded-full bg-primary align-middle"
    />
  );
}

/**
 * Restores the default; shown on row hover or focus (always on touch screens, which have no
 * hover), and only while the value differs.
 */
export function ResetButton({ descriptor }: { readonly descriptor: BoundSettingsItemDescriptor }) {
  const { modified, reset } = useSettingBindingState(descriptor.binding);
  if (!modified) return null;
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={`Reset ${descriptor.label} to default`}
      title="Reset to default"
      className="opacity-0 transition-opacity group-hover/setting-row:opacity-100 group-focus-within/setting-row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
      onClick={reset}
    >
      <RotateCcwIcon className="size-3.5" />
    </Button>
  );
}
