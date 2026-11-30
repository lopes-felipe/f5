import { SETTINGS_ITEM_ROUTES } from "../settingsRouting";
import type { SettingsItemDescriptor } from "../settingsSearch";

const items = [
  ["performance.overview", "Resource overview", "See CPU, resident memory, and resource pressure."],
  ["performance.groups", "Where resources go", "Compare server, agent, terminal, and tool usage."],
  [
    "performance.threads",
    "Thread resource usage",
    "Find the threads using the most resident memory.",
  ],
  ["performance.processes", "Processes", "Inspect attributed processes and detached jobs."],
  [
    "performance.activity",
    "Server activity",
    "See Git commands, RPCs, and workspace watch activity.",
  ],
  [
    "performance.server-health",
    "Server health",
    "See slow requests, event loop delay, and heap usage.",
  ],
  [
    "performance.diagnose",
    "Diagnose performance",
    "Record a CPU profile or export resource samples.",
  ],
  ["performance.controls", "Resource controls", "Manage agent priority, idle stops, and history."],
] as const;

export const PERFORMANCE_SETTINGS_DESCRIPTORS: readonly SettingsItemDescriptor[] = items.map(
  ([id, label, description]) => ({
    ...SETTINGS_ITEM_ROUTES[id],
    label,
    description,
    keywords: ["performance", "cpu", "memory", "processes", "activity"],
    targetSelector: '[data-settings-search-target="' + id + '"]',
  }),
);
