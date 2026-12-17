import { DoctorDiagnosticsSettings } from "../settings/DoctorDiagnosticsSettings";
import { useScrollToSettingsItem } from "../settings/useScrollToSettingsItem";
import { ServerHealthSettings } from "../settings/ServerHealthSettings";
import { PerformanceSettings } from "../settings/categories/PerformanceSettings";
import { StorageSettings } from "../settings/categories/StorageSettings";
import { UnderlineTabs } from "../ui/underline-tabs";

export const SYSTEM_STATUS_TABS = ["performance", "storage", "health"] as const;
export type SystemStatusTab = (typeof SYSTEM_STATUS_TABS)[number];

const TAB_LABELS: Record<SystemStatusTab, string> = {
  performance: "Performance",
  storage: "Storage",
  health: "Health",
};

export function isSystemStatusTab(value: unknown): value is SystemStatusTab {
  return typeof value === "string" && (SYSTEM_STATUS_TABS as readonly string[]).includes(value);
}

/**
 * System status: live performance, storage usage and cleanup, and server health. These
 * were Settings pages; they show how F5 is running rather than how it is configured.
 */
export function SystemStatusPage({
  tab,
  item,
  onTabChange,
}: {
  readonly tab: SystemStatusTab;
  readonly item?: string | undefined;
  readonly onTabChange: (tab: SystemStatusTab) => void;
}) {
  useScrollToSettingsItem(item, tab);
  return (
    <main className="mx-auto w-full max-w-4xl space-y-6 p-4 sm:p-8">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold text-foreground">System status</h1>
        <p className="text-ui text-muted-foreground">
          How F5 and its agents are running on this computer.
        </p>
      </div>
      <UnderlineTabs
        aria-label="System status views"
        value={tab}
        onValueChange={onTabChange}
        tabs={SYSTEM_STATUS_TABS.map((value) => ({ value, label: TAB_LABELS[value] }))}
      />
      <div className="space-y-6" data-system-status-tab={tab}>
        {tab === "performance" ? <PerformanceSettings /> : null}
        {tab === "storage" ? <StorageSettings view="overview" /> : null}
        {tab === "health" ? (
          <>
            <ServerHealthSettings />
            <DoctorDiagnosticsSettings />
          </>
        ) : null}
      </div>
    </main>
  );
}
