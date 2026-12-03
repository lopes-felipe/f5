import { type ComponentType, lazy, type LazyExoticComponent } from "react";

import type { SettingsCategory } from "./settingsRouting";

type CategoryModule = { readonly default: ComponentType };

/**
 * Code-split settings pages. Each page loads the first time it is opened (or
 * preloaded), so opening Settings does not download, render or query every page.
 * The project-scope override pages live in `ProjectSettingsScope` and stay eager.
 */
export const SETTINGS_CATEGORY_LOADERS: Readonly<
  Partial<Record<SettingsCategory, () => Promise<CategoryModule>>>
> = {
  general: () =>
    import("./categories/GeneralSettings").then((m) => ({ default: m.GeneralSettings })),
  appearance: () =>
    import("./categories/AppearanceSettings").then((m) => ({ default: m.AppearanceSettings })),
  conversation: () =>
    import("./categories/ConversationSettings").then((m) => ({
      default: m.ConversationSettings,
    })),
  keyboard: () =>
    import("./categories/KeyboardSettings").then((m) => ({ default: m.KeyboardSettings })),
  notifications: () =>
    import("./categories/NotificationsSettings").then((m) => ({
      default: m.NotificationsSettings,
    })),
  phone: () => import("./PhoneAccessSettings").then((m) => ({ default: m.PhoneAccessSettings })),
  providers: () =>
    import("./categories/ProvidersSettings").then((m) => ({ default: m.ProvidersSettings })),
  threads: () =>
    import("./categories/ThreadsSettings").then((m) => ({ default: m.ThreadsSettings })),
  tools: () => import("./categories/ToolsSettings").then((m) => ({ default: m.ToolsSettings })),
  browser: () =>
    import("./categories/BrowserComputerSettings").then((m) => ({
      default: m.BrowserComputerSettings,
    })),
  projects: () =>
    import("./categories/ProjectsSettings").then((m) => ({ default: m.ProjectsSettings })),
  environments: () =>
    import("./EnvironmentsSettings").then((m) => ({ default: m.EnvironmentsSettings })),
  git: () => import("./categories/GitSettings").then((m) => ({ default: m.GitSettings })),
  accounts: () =>
    import("./categories/AccountsSettings").then((m) => ({ default: m.AccountsSettings })),
  storage: () =>
    import("./categories/StorageSettings").then((m) => ({ default: m.StorageSettings })),
  performance: () =>
    import("./categories/PerformanceSettings").then((m) => ({
      default: m.PerformanceSettings,
    })),
  archive: () =>
    import("./categories/ArchiveSettings").then((m) => ({ default: m.ArchiveSettings })),
  about: () => import("./categories/AboutSettings").then((m) => ({ default: m.AboutSettings })),
  project: () =>
    import("./categories/ProjectSettings").then((m) => ({ default: m.ProjectSettings })),
};

const lazyCategories = new Map<SettingsCategory, LazyExoticComponent<ComponentType>>();

/** The lazy component for a settings page, created once per category. */
export function lazySettingsCategory(
  category: SettingsCategory,
): LazyExoticComponent<ComponentType> | null {
  const loader = SETTINGS_CATEGORY_LOADERS[category];
  if (!loader) return null;
  let component = lazyCategories.get(category);
  if (!component) {
    // A failed chunk load (offline, or a stale chunk after a deploy) would otherwise stay
    // cached in the lazy component forever. Evict it so a retry downloads again.
    component = lazy(() =>
      loader().catch((error: unknown) => {
        lazyCategories.delete(category);
        throw error;
      }),
    );
    lazyCategories.set(category, component);
  }
  return component;
}

/**
 * Starts downloading a page's code without rendering it. Safe to call repeatedly; the
 * promise settles once the download does and never rejects.
 */
export function preloadSettingsCategory(category: SettingsCategory): Promise<void> {
  return (SETTINGS_CATEGORY_LOADERS[category]?.() ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}
